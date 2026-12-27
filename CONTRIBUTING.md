# Contributing

## Run the tests

The tests need a real MongoDB as a replica set. With Docker:

```bash
docker run -d --name mongodash-test-mongo -p 27017:27017 mongo:7 --replSet rs0 --bind_ip_all

# Wait a few seconds, then:
docker exec mongodash-test-mongo mongosh --quiet --eval \
    "rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: '127.0.0.1:27017' }] })"
```

Install, build and run everything:

```bash
npm ci
npm run build
npm test
```

The build is needed because some checks look at the finished package. For a quick run, `npm run test:simple` is enough, also with one file: `npm run test:simple -- test/withLock.ts`.

By default, the tests connect to `127.0.0.1:27017`, and every Jest worker uses its own database. To use another replica set, set `MONGODB_URI`. All workers then share one database, so run them one after another:

```bash
MONGODB_URI='mongodb://127.0.0.1:27017/mongodashTesting?replicaSet=rs0' \
    npm run test:simple -- --runInBand
```

| Command | What it does |
| :--- | :--- |
| `npm test` | Lint, tests with coverage, and checks of the package exports |
| `npm run test:simple` | Only the tests |
| `npm run test:watch` | The tests in watch mode |
| `npm run test:lint` | ESLint |
| `npm run test:ts` | Type-checks `src/` and `test/` |
| `npm run test:types` | Type-checks an example app with every supported driver |
| `npm run test:matrix` | Runs one job of the CI matrix in Docker |
| `npm run test:stryker` | Mutation tests, slow |

## Change the documentation

The pages are in `docs/`. `npm run docs:dev` shows them on `http://localhost:5173/mongodash/`.

```bash
npm run docs:build
npm run docs:check
```

The check compiles every TypeScript example that has an import, follows all links including those in error messages, and looks for exports that the API reference does not name. It runs in CI too. Names that examples use without a definition, such as `mailer`, are declared in `scripts/docs-examples.d.ts`.

If a page or a heading moves, add its old address to `docs/.vitepress/moved.json`, because released versions and other sites link to it.

The diagrams are SVG files in `docs/diagrams/`, shown with `<Diagram name="...">`. Classes say when a part is visible: `from-2` from step 2 on, `until-3` up to step 3, `on-2` is highlighted in step 2, and `go-2` moves in step 2 by `--dx` and `--dy`. Write the same steps as a numbered list below the picture, because that list is all that a screen reader or a coding agent gets.

## Commits

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) in lower case, for example `fix(cron): keep the lock during a long run`. A hook checks them.
