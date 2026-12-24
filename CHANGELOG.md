# Changelog

## Unreleased

- Reading a whole collection (`exportAll`, `planImport`, an `encrypted` provider's `getList`) goes on when the store returns shorter pages than asked, until `total` items are read.
- `applyImport` with `overwrite`, on a provider without `upsert`, clears the fields of the app's schema that the incoming item lacks, by writing them as `undefined`. Fields only the store knows are left alone. When the store refuses that, or keeps the old values anyway, the item is listed in `failed` rather than `overwritten`, with the names of the fields.
- Importing the same file again makes no second copy: a conflicting item counts as `identical` when `renameKey` leads to the copy an earlier import kept. A `renameKey` that makes a fresh id each time still adds one. So does a store that adds fields of its own to what it creates: pass `equals` to `planImport` to ignore them. The check needs the plan `planImport` returned, not a copy of it.
- `applyImport` lists a renamed item in `failed`, and does not store it, when the schema refuses the new id. Give ids it takes with `renameKey`; number ids stay numbers.
- An item whose migration throws is listed in `rejected`; the rest of the file is still read. `runMigrations`, `unwrap` and `readLink` throw a `HoldallError` (`invalid`) for it, with the migration's own error as `detail.cause`.
- `sealEncryptedFile` refuses an iteration count above `DEFAULT_MAX_PBKDF2_ITERATIONS`, which opening the file refuses unless told otherwise. Key bundles already did. For a higher count, leave `kdf` out and open the file with the key.
- Adding a param to an address whose fragment is one bare word (an anchor, `#section-3`) replaces it. It became a param with no value.
