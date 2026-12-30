# Deputy

Deputy is a single-owner assistant built with Eve and Next.js. Its private dashboard brings together chat, a message inbox, feedback and coding tasks.

- **Cloud feedback** can turn a specific bug or feature report into a tested, independently reviewed **public draft pull request**. This optional workflow uses GitHub Actions and a paid model configured in Deputy. A person reviews, merges and deploys changes.
- **T3 Code** lets you send tasks to your connected devices from chat. You approve each launch and follow-up.

## Try it locally

Use Node.js 26, npm, Git and tar on macOS, Linux or WSL2. Start from the repository root.

```sh
cd deputy
npm ci
PUBLIC_BASE_URL=http://127.0.0.1:3000 npm run dev:web
```

Open [the dashboard](http://127.0.0.1:3000/dashboard). Development bypasses owner login. Keep it on loopback. The checkout builds with an empty memory snapshot and no model keys.

See the [application guide](deputy/README.md) for [configuration](deputy/.env.example), [cloud workflow setup](deputy/README.md#cloud-factory-setup-and-limits), [T3 Connect](deputy/README.md#t3-connect), [verification and deployment](deputy/README.md#deploying-on-railway). Never include private data, credentials, snapshots or service URLs in public issues, feedback for cloud coding, or commits.

Deputy is an independent, unofficial client based on [T3 Code](https://github.com/pingdotgg/t3code). T3 Tools, Inc. has no affiliation with Deputy and does not endorse or maintain it.
