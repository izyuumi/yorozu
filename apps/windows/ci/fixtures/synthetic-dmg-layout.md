# Synthetic DMG layout fixture

`synthetic-dmg-layout.dsstore.gz.b64` contains a Finder layout generated in a disposable temporary workspace with [ds_store 1.3.2](https://pypi.org/project/ds-store/1.3.2/) (official wheel SHA-256 `3b37332d9f8c18ff04c385d2933b66a1d84950071364f94bfc5f5a3ab1fb361e`) and [mac_alias 2.2.2](https://pypi.org/project/mac-alias/2.2.2/) (official wheel SHA-256 `504ab8ac546f35bbd75ad014d6ad977c426660aa721f2cd3acf3dc2f664141bd`). The wheels were unpacked without installing either package. These packages are not runtime or CI dependencies.

The only records are `Yorozu.app` icon position (180, 170), `Applications` icon position (480, 170), and a synthetic root window bounds `(100,100; 660x400)` with toolbar and status bar hidden. The generated file was read back and a second generation compared byte-for-byte. There are no machine, account, volume alias, or personal identifiers in the fixture. The uncompressed DS_Store SHA-256 is `6924b42130666f0316cc5e38a43d0d260e97d9d8f4c7939ff73c7f012aca643e`.

The test decodes the fixture using macOS `base64` and `gzip`, verifies its hash and compares the actual original and final mounted layout. It does not open Finder or launch an app.
