import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

import { reader } from "../agent/lib/imap/reader";

// Exercise the actual embedded reader with synthetic IMAP and a private temporary home.
// Nothing in this test starts SSH or contacts the server.
it("reads a UID snapshot using verified TLS and PEEK, extracts only inline text, and keeps delivery times and thread roots", () => {
  const [command, code, tail] = reader.split("'");
  expect(command).toBe("exec /usr/bin/python3 -I -B -u -c ");
  expect(tail).toBe("");
  const input = '__name__ = "fixture"\n' + code + String.raw`
from email.message import EmailMessage
from io import StringIO
from tempfile import TemporaryDirectory
from unittest.mock import patch

class Fixture:
    def __init__(self, host, port, ssl_context, timeout):
        assert (host, port) == ("imap.example.org", 993)
        assert ssl_context.verify_mode == ssl.CERT_REQUIRED and ssl_context.check_hostname
        assert 0 < timeout <= 20

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def authenticate(self, mechanism, callback):
        assert mechanism == "PLAIN" and callback(None) == b"\0sample\\fixture\0synthetic"

    def select(self, folder, readonly):
        assert folder == "INBOX" and readonly is True
        return "OK", [b"3"]

    def response(self, key):
        assert key == "UIDVALIDITY"
        return key, [b"42"]

    def uid(self, operation, *args):
        if operation == "SEARCH":
            assert args == (None, "SINCE", "09-Nov-2026")
            return "OK", [b"1 5 41 92 130 225"]
        assert operation == "FETCH"
        uids, fields = args
        if fields == "(UID INTERNALDATE)":
            assert uids == "225,130,92,41,5,1"
            return "OK", [b'7 (UID 998 FLAGS ())', b'4 (FLAGS ())',
                          b'9 (UID 998 INTERNALDATE "10-Dec-2026 14:01:00 +0200")',
                          b'6 (UID 130 INTERNALDATE "10-Dec-2026 14:03:00 +0200")',
                          b'5 (UID 92 INTERNALDATE "10-Dec-2026 14:02:00 +0200")',
                          b'1 (UID 1 INTERNALDATE " 9-Nov-2026 10:00:00 +0100")',
                          b'2 (UID 5 INTERNALDATE "10-Dec-2026 13:00:00 +0100")',
                          b'3 (INTERNALDATE "10-Dec-2026 14:01:00 +0200" UID 41)']
        assert uids in ("130", "92", "41", "5") and fields == "(UID BODY.PEEK[]<0.524289>)"
        if uids == "130":
            return "OK", [b'99 (UID 998 FLAGS ())', (b'99 (UID 998 RFC822.SIZE 6 BODY[]<0>', b"hidden"), b")"]
        msg = EmailMessage()
        msg["Date"] = "Sat, 31 Dec 1994 23:59:59 +0000"
        if uids == "92":
            msg.set_content("<![invalid[broken]]>", subtype="html")
        elif uids == "41":
            msg["References"] = "<root@SYNTHETIC> <child@synthetic>"
            msg["In-Reply-To"] = "<child@synthetic>"
            msg.set_content("<html><head><style>hidden</style></head><body>Visible<script>hidden</script></body></html>", subtype="html")
            msg.make_mixed()
            named = EmailMessage()
            named.set_content("hidden filename-only attachment")
            named.set_param("name", "extra.txt")
            msg.attach(named)
            nested = EmailMessage()
            nested.set_content("hidden inside named container")
            nested.make_mixed()
            nested.set_param("name", "bundle")
            msg.attach(nested)
        else:
            msg["Message-ID"] = "<root@synthetic>"
            msg.set_content("Café")
            msg.add_attachment(b"hidden", maintype="text", subtype="plain", filename="hidden")
        raw = msg.as_bytes()
        # Exchange can advertise an estimate above or below the returned body length.
        size = len(raw) + (100 if uids == "41" else -100)
        body = "BODY[]<0> {" + str(len(raw)) + "}"
        attrs = ("1 (UID " + uids + " RFC822.SIZE " + str(size) + " " + body).encode()
        if uids == "5":
            return "OK", [(("2 (" + body).encode(), raw), (" UID 5 RFC822.SIZE " + str(size) + ")").encode()]
        return "OK", [b'7 (UID 998 FLAGS ())', (attrs, raw), b")"]

with TemporaryDirectory() as home, patch.object(Path, "home", return_value=Path(home)), patch.object(imaplib, "IMAP4_SSL", Fixture):
    settings = dict(host="imap.example.org", directory="example", file="mail.json", domain="sample", legacy=True, cutoff=1794312000000)
    base = Path(home) / ".config/example"
    base.mkdir(mode=0o700, parents=True)
    file = base / "mail.json"
    file.write_text(json.dumps({"username": "fixture", "password": "synthetic"}))
    file.chmod(0o644)
    try:
        credentials(settings)
        raise AssertionError("exposed credentials accepted")
    except PermissionError:
        pass
    file.chmod(0o600)
    sys.stdin = StringIO(json.dumps(settings) + "\n[130,92,41,5]\n")
    feed = PlainText.feed
    def malformed(self, text):
        if "invalid" in text:
            raise AssertionError("hidden malformed HTML")
        return feed(self, text)
    with patch.object(PlainText, "feed", malformed):
        main()
    assert thread({"In-Reply-To": "<root@synthetic>"}) == digest("root@synthetic")
    assert thread({"Message-ID": "invalid"}) is None
    clipped = project(99, b"Subject: example\n\n" + b"x" * 64001, False)
    assert clipped["truncated"] and len(clipped["text"]) == 64000

    class Boundary:
        def __init__(self, length):
            self.length = length
        def uid(self, operation, uid, fields):
            assert operation == "FETCH" and fields == "(UID BODY.PEEK[]<0.524289>)"
            raw = b"Content-Disposition: attachment\r\n\r\n".ljust(self.length, b"x")
            return "OK", [(("2 (UID " + uid + " BODY[]<0> {" + str(self.length) + "}").encode(), raw), b")"]

    assert not read(Boundary(524288), 4)["truncated"]
    assert read(Boundary(524289), 4)["truncated"]
    assert read(Boundary(524290), 4) is None
`;
  const result = spawnSync("python3", ["-I", "-B", "-"], { input, encoding: "utf8", timeout: 5000 });
  expect(result.status, result.stderr).toBe(0);
  const [account, dates, missing, malformed, reply, root, end] = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(account).toEqual({ account: expect.stringMatching(/^[0-9a-f]{64}$/), validity: 42 });
  const when = Date.parse("2026-12-10T12:00:00Z");
  expect(dates).toEqual([[225, null], [130, when + 180_000], [92, when + 120_000],
    [41, when + 60_000], [5, when], [1, Date.parse("2026-11-09T09:00:00Z")]]);
  expect(missing).toBeNull();
  expect(malformed).toEqual({ uid: 92, from: "", subject: "", text: "", threadId: null, truncated: true });
  expect(reply).toMatchObject({ uid: 41, text: "Visible", truncated: false, threadId: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(root).toMatchObject({ uid: 5, text: "Café\n", truncated: false, threadId: reply.threadId });
  expect(end).toEqual([]);
  expect(result.stdout).not.toContain("hidden");
  expect(result.stdout).not.toContain("synthetic");
});
