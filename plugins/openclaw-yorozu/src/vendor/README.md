# Vendored code

The host plugin ships as a package without `node_modules` (`scripts/build-package.mjs`, `.github/workflows/release-host.yml`), so the ML-KEM-768 code for the post-quantum handshake (`docs/designs/pq-hybrid-kex.md`) lives here instead of in an npm dependency.

| Folder | Package | Version | Files |
| --- | --- | --- | --- |
| `noble/post-quantum` | [`@noble/post-quantum`](https://github.com/paulmillr/noble-post-quantum) | 0.7.1 | `ml-kem`, `_crystals`, `utils` |
| `noble/hashes` | [`@noble/hashes`](https://github.com/paulmillr/noble-hashes) | 2.4.0 | `sha3`, `_u64`, `utils` |
| `noble/curves` | [`@noble/curves`](https://github.com/paulmillr/noble-curves) | 2.4.0 | `utils`, `abstract/fft`, `abstract/modular` |

Each file is the published npm `.js` and `.d.ts` file of that version, unchanged except that the `@noble/hashes/…` and `@noble/curves/…` import specifiers point to the sibling folders here. Each folder keeps its package's MIT `LICENSE`.

Only `ml_kem768` is used, from `src/wire.ts`. Randomness for it comes from `node:crypto`; noble's own random source is never reached. To update, replace the files from the new tarballs, rewrite the same import specifiers, and run the ML-KEM known-answer test (`test/mlkem.test.ts`).
