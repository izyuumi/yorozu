# CMLKEMNative

ML-KEM-768 (FIPS 203) for YorozuWire on iOS 18 to 25 and macOS 15 to 25, where CryptoKit has no `MLKEM768`. On iOS 26 and macOS 26 and later YorozuWire uses CryptoKit instead (see `Sources/YorozuWire/MLKEM.swift`); both backends are tested on every OS.

## Upstream

- Project: [pq-code-package/mlkem-native](https://github.com/pq-code-package/mlkem-native)
- Version: v2.1.0 (git tag `v2.1.0`), taken from the release tarball. The tarball does not record the commit hash; the tag is the reference.
- License: Apache-2.0 OR ISC OR MIT, see [LICENSE](LICENSE) (the upstream file, unchanged). YorozuWire uses it under the MIT option.

## What is here

- `mlkem/`: the upstream `mlkem/` folder, files byte for byte as released, without the native backends (`mlkem/src/native/`, `mlkem/src/fips202/native/`) and without `mlkem_native_asm.S`. This is the portable C build, so it compiles for every Apple architecture and the simulators.
- `yorozu_mlkem.c`: the single compilation unit. It sets `MLK_CONFIG_FILE` and includes `mlkem/mlkem_native.c` (the upstream monolithic build). It is the only file SwiftPM compiles in this target.
- `yorozu_mlkem_config.h`: the build configuration. `MLK_CONFIG_PARAMETER_SET` 768, namespace prefix `yorozu_mlkem768`, `MLK_CONFIG_NO_ASM`, `mlk_randombytes` from `SecRandomCopyBytes`, and `mlk_zeroize` through `memset_s`.
- `include/CMLKEMNative.h`: the functions YorozuWire calls (key pair from a 64-byte seed `d || z` or from the system random source, encapsulation with explicit or system randomness, decapsulation, and a wipe helper).

## Updating

Replace `mlkem/` with the new release's `mlkem/` folder, delete the native backends and `mlkem_native_asm.S` again, update the version above, and run `swift test --package-path packages/YorozuWire` (the ACVP known-answer tests cover this backend directly).
