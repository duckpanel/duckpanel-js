# The Vite fixture's build

A **real** Vite build, recorded so the server's own tests can resolve a frame from it.
Nothing here is synthetic: these are the bytes
`packages/web`'s plugin produced when it built `packages/web/test/fixture-vite` — a page with one button, an
entry, and a lazily imported module whose function throws.

`vite_lazy_chunk_frame_maps_to_source` uploads every map listed
in `web-build.json` under its own file name (`?file=`, as `duckpanel-upload-sourcemaps --build`
does), posts the `$error` in `frame.json`, and reads the issue back: each of its two frames must
name the file and line it was recorded with — one through the **lazy** chunk's map, one through
the **entry**'s.

## The source paths are root-relative

A map names its sources from the map's own folder, which for `dist/assets` is `../../src/lazy.ts`.
This plugin rewrites them (`output.sourcemapPathTransform`) to be relative to the **project root**,
so a frame reads `src/lazy.ts` — and, for an app whose root is a workspace member, the path from
that root. That is the path a report shows, so it has to be the path a reader can open; the
`../../` form is only true beside the map, which no reader has.

## Regenerate

The build is what the SDK's own tests run, so one command records it:

```
cd packages/web && npm test
```

`test/vite.test.ts`'s `lazy_chunk_frame_maps_end_to_end` test builds the fixture, and rewrites
`assets/`, `web-build.json` and `frame.json` here. It deletes only those three, so this README
stays. Commit the result with the change that produced it. Copy this folder into the server repo at
`server/tests/fixtures/sourcemaps/vite/` so its Rust test reads the same build.

The build is deterministic (chunk names are content hashes), so a re-run with no code change
leaves the files identical. `test/vite.test.ts`'s `the_debug_id_is_the_recorded_one` compares a
fresh build against the `debugId` recorded here: if that test fails, the id's derivation changed,
and the new id is the change under review.

## What the files are

- `assets/index-<hash>.js` + `.map` — the entry chunk: the build's own preamble and the app's
  entry module. The plugin stamped `globalThis.__DUCKPANEL_DEBUG_ID__` onto its first line, which
  moved every column of that line, so the map's first line was moved by the stamp's length with it.
- `assets/lazy-<hash>.js` + `.map` — the lazily imported chunk, the one that throws.
- `web-build.json` — the build's one debug id and one map per chunk, exactly the file the upload
  command reads.
- `frame.json` — the report a browser sends, one frame per chunk, in the order a stack has them
  (the throw first, its caller below):

  | field | value | where it came from |
  |---|---|---|
  | `message` | the throw's message | `packages/web/test/fixture-vite/src/lazy.ts` |
  | `frames[].file` | `lazy-<hash>.js`, `index-<hash>.js` | the chunk's name, the last segment of the URL a stack names |
  | `frames[].line` | 1 | the generated line the position sits on: every chunk here is one line |
  | `frames[].column` | 26 and 2371 | the generated column of that position, **counted from 0**, the wire's column base |
  | `frames[].function` | `boom` | the function the frame named; the entry's frame is a module-level position, so it names none |
  | `frames[].source` | `src/lazy.ts`, `src/main.ts` | the position's file, as that chunk's map names it |
  | `frames[].sourceLine` | 9 and 6 | the line of the string that marked the position, counted in the source file, not in the map |

The minified lazy chunk is one line; `function e(){throw Error(\`…\`)}export{e as boom};` means
the message starts at column 26, and the map's token there is the `throw` on the source's line 9. The
entry's frame is the built position of the `#go` selector, which is line 6 of `src/main.ts` — the
`querySelector` call the app's click handler is registered on. It is top-level module code, not a
callback's body, which is why the frame names no function.
