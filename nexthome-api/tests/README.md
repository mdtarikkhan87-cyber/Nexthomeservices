# Automated tests

These are the checks GitHub Actions runs on every push and pull request (`.github/workflows/ci.yml`), and the
same ones to run by hand before merging. Nothing here uses real credentials or real services.

| Folder | What | Needs |
|---|---|---|
| `nexthome-api/tests/*.mjs` | API suites: the real API against a real Postgres, fake S3, fake Paystack | Postgres on `localhost:5432` (user/password `postgres`) |
| `e2e/*.mjs` | Browser suites: headless Chrome against the production build of the site + the API | the above, a web build, Chrome |
| `nexthome-api/tests/fakes/` | the fake S3, fake Paystack and fake Sentry ingest servers | nothing |
| `nexthome-api/tests/run.mjs` | runs ONE suite on a fresh throwaway stack | |

## Run one suite

```
node nexthome-api/tests/run.mjs deltest          # an API suite
node nexthome-api/tests/run.mjs --list-json      # every suite name
```

For each run it drops and re-creates the database `nexthome_deltest`, migrates, seeds, starts the fakes and the API,
runs the suite, then stops everything it started. It uses fixed ports (API 4001 for API suites, 4000 for browser
suites, web 3000, fake S3 4010, fake Paystack 4020, fake Sentry 4030) and refuses to start if one is already in use.
**It deletes the database `nexthome_deltest`; never point `TEST_DB_ADMIN_URL` at anything you care about.**

Browser suites need a production build with the API address baked in, plus `npm ci` in `nexthome-api/` and `e2e/`:

```
NEXT_PUBLIC_API_URL=http://localhost:4000 NEXT_PUBLIC_SENTRY_DSN_FRONTEND=http://fakepublickey@127.0.0.1:4030/1 npm run build
node nexthome-api/tests/run.mjs phase2ui
```

Set `CHROME_PATH` if Chrome isn't in the usual place. `--real-paystack` runs the Paystack suites against Paystack's
real TEST-mode API using the keys in `nexthome-api/.env` instead of the fake.

## Why nothing real can be reached

The runner sets the environment for every process it starts: random throwaway JWT and fake Paystack keys, fake AWS
values pointing at the fake S3, and Twilio, Termii and Brevo switched off, so a developer's own `.env` can't leak real
credentials into a test. The API only honours `PAYSTACK_API_URL` (the fake's address) together with a `sk_test_` key.

Error monitoring: the runner blanks `SENTRY_DSN_API`, so the API under test reports nothing. The web build used by the
browser suites carries a DSN pointing at the fake Sentry ingest on :4030 (so they run with monitoring on, like
production), and the runner refuses a build that contains a real Sentry ingest address. `sentrytest` (API) and
`sentryui` (browser) read what arrives at the fake to check what is, and is not, sent.

## Adding a suite

Drop a `.mjs` file in `nexthome-api/tests/` (API) or `e2e/` (browser). CI discovers it by name; no workflow edit is
needed. It must print a final line like `12 passed, 0 failed` and exit non-zero on any failure (see `subhelpers.mjs`:
`ok(...)` and `done()`). A suite that prints no such line, or runs zero checks, counts as a failure.
