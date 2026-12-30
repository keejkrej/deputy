// A fixed POSIX command. The validated mailbox settings, cutoff and requested
// UIDs travel over stdin. The login and password stay on the mail reader host.
export const reader = String.raw`exec /usr/bin/python3 -I -B -u -c '
import hashlib, imaplib, json, os, re, ssl, stat, sys
from datetime import datetime, timedelta
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser
from html.parser import HTMLParser
from pathlib import Path
from zoneinfo import ZoneInfo

def credentials(settings):
    directory, name = settings["directory"], settings["file"]
    if not all(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}", part) for part in (directory, name)):
        raise ValueError()
    base = os.open(Path.home() / ".config" / directory, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        private(base, stat.S_ISDIR)
        fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=base)
        with os.fdopen(fd, "rb") as file:
            private(fd, stat.S_ISREG)
            config = json.loads(file.read(16384))
    finally:
        os.close(base)
    user = config["username"]
    if settings.get("domain") and "\\" not in user:
        user = settings["domain"] + "\\" + user
    return user, config["password"]

def private(fd, kind):
    info = os.fstat(fd)
    if not kind(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError()

def checked(reply):
    status, data = reply
    if status != "OK":
        raise RuntimeError()
    return data

def emit(item):
    print(json.dumps(item, ensure_ascii=True), flush=True)

def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()

def thread(message):
    for key in ("References", "In-Reply-To", "Message-ID"):
        match = re.search(r"<([^\s<>@]+)@([^\s<>@]+)>", str(message.get(key, ""))[:8192])
        if match:
            return digest(match[1] + "@" + match[2].lower())

class PlainText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.hidden = 0
        self.chunks = []

    def handle_starttag(self, tag, attrs):
        if tag in ("head", "script", "style"):
            self.hidden += 1
        elif tag in ("p", "br", "div", "li", "tr"):
            self.chunks.append("\n")

    def handle_endtag(self, tag):
        if tag in ("head", "script", "style"):
            self.hidden = max(0, self.hidden - 1)

    def handle_data(self, data):
        if not self.hidden:
            self.chunks.append(data)

class MailPart(EmailMessage):
    # A filename can be the only indication that a text part or a multipart tree is a file.
    def is_attachment(self):
        return super().is_attachment() or self.get_filename() is not None

def project(uid, raw, clipped):
    msg = BytesParser(_class=MailPart, policy=policy.default).parsebytes(raw)
    text = ""
    part = msg.get_body(preferencelist=("plain", "html"))
    if part is not None and not part.is_attachment():
        try:
            text = part.get_content()
        except (LookupError, UnicodeError):
            text = (part.get_payload(decode=True) or b"").decode("utf-8", "replace")
            clipped = True
        if part.get_content_type() == "text/html":
            parser = PlainText()
            parser.feed(text)
            parser.close()
            text = "".join(parser.chunks).strip()
    return {"uid": uid, "threadId": thread(msg), "from": str(msg.get("From", ""))[:320],
            "subject": str(msg.get("Subject", ""))[:512], "text": text[:64000],
            "truncated": clipped or len(text) > 64000}

def read(conn, uid):
    # Exchange estimates RFC822.SIZE in either direction. A single extra byte proves clipping.
    limit = 512 * 1024
    status, rows = conn.uid("FETCH", str(uid), f"(UID BODY.PEEK[]<0.{limit + 1}>)")
    if status != "OK":
        return None
    for i, item in enumerate(rows):
        if not isinstance(item, tuple):
            continue
        attrs, raw = item
        # UID can follow the literal. Never borrow attributes from an unrelated FETCH.
        if i + 1 < len(rows) and isinstance(rows[i+1], bytes) and rows[i+1].startswith(b" "):
            attrs += rows[i+1]
        found = re.search(rb"\bUID (\d+)", attrs, re.I)
        if not found or int(found[1]) != uid or not re.search(rb"\bBODY\[\](?:<0>)?(?: |$)", attrs, re.I):
            continue
        if len(raw) > limit + 1:
            return None
        try:
            return project(uid, raw[:limit], len(raw) > limit)
        except Exception:
            # A malformed header, MIME part or HTML document affects only this projection.
            return {"uid": uid, "from": "", "subject": "", "threadId": None, "text": "", "truncated": True}

def scan(conn, account, cutoff):
    checked(conn.select("INBOX", readonly=True))
    validity = int(conn.response("UIDVALIDITY")[1][-1])
    emit({"account": account, "validity": validity})
    # IMAP SINCE ignores time and offset. Include an extra day, then compare the parsed
    # INTERNALDATE with the hub cutoff. Never trust a message Date header for retention.
    since = datetime.fromtimestamp(cutoff / 1000, ZoneInfo("Europe/Berlin")) - timedelta(days=1)
    result = checked(conn.uid("SEARCH", None, "SINCE", since.strftime("%d-%b-%Y")))
    uids = sorted(set(map(int, (result[0] or b"").split())), reverse=True)
    if len(uids) > 50000:
        raise ValueError()
    for start in range(0, len(uids), 100):
        batch = uids[start:start + 100]
        rows = checked(conn.uid("FETCH", ",".join(map(str, batch)), "(UID INTERNALDATE)"))
        times = {}
        for row in rows:
            if not isinstance(row, bytes):
                continue
            found = re.search(rb"\bUID (\d+)", row, re.I)
            date = re.search(rb"\bINTERNALDATE \"([^\"]+)\"", row, re.I)
            if not found or not date or int(found[1]) not in batch:
                continue
            try:
                parsed = datetime.strptime(date[1].decode("ascii").strip(), "%d-%b-%Y %H:%M:%S %z")
                times[int(found[1])] = int(parsed.timestamp()) * 1000
            except ValueError:
                continue
        emit([[uid, times.get(uid)] for uid in batch])
        requested = json.loads(sys.stdin.readline(2048))
        if not isinstance(requested, list) or len(requested) > len(batch):
            raise ValueError()
        for uid in requested:
            if type(uid) is not int or uid not in times:
                raise ValueError()
            emit(read(conn, uid))
    emit([])

def main():
    settings = json.loads(sys.stdin.readline(2048))
    host = settings["host"]
    login, password = credentials(settings)
    account = login.casefold() if settings["legacy"] else host.lower() + "\0" + login.casefold()
    with imaplib.IMAP4_SSL(host, 993, ssl_context=ssl.create_default_context(), timeout=12) as conn:
        conn.authenticate("PLAIN", lambda _: ("\0" + login + "\0" + password).encode())
        scan(conn, digest(account), int(settings["cutoff"]))

if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
'`;
