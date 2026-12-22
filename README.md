# Pingolin Track web app

The code of the web app at track.pingolin.com. The servers aren't included.

## Build

With Node 22:

```bash
cd ui
npm ci
npm run build      # output in ui/dist
npm test
```

Or with Docker, output in `/app/dist` of the image:

```bash
docker build -t track-web-build .
```

## Contributing and security

One snapshot per release, tagged with its version. Development happens
elsewhere, so there are no pull requests or issues here.

Report security problems to **security@mail.pingolin.com**, not in public.

## Licence

GNU General Public License, version 3 or later: [LICENSE](LICENSE). Bundled
components have their own: [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

The Pingolin name and logos are trademarks of Pingolin LLC, not covered by the
licence. A modified version you distribute must not use them.
