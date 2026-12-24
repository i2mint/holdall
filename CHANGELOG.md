# Changelog

## Unreleased

- Reading a whole collection (`exportAll`, `planImport`, an `encrypted` provider's `getList`) goes on when the store returns shorter pages than asked, until `total` items are read.
- `applyImport` with `overwrite`, on a provider without `upsert`, clears the fields that the incoming item lacks. When the store keeps them anyway, the item is listed in `failed` rather than `overwritten`.
- Importing the same file again changes nothing: a conflicting item that an earlier import kept under a new key counts as `identical`.
- `applyImport` lists a renamed item in `failed`, and does not store it, when the schema refuses the new id. Give ids it takes with `renameKey`; number ids stay numbers.
- An item whose migration throws is listed in `rejected`; the rest of the file is still read.
- `sealEncryptedFile` refuses an iteration count above `DEFAULT_MAX_PBKDF2_ITERATIONS`, which opening the file would refuse.
- Adding a param to an address with a plain anchor (`#section-3`) replaces the anchor.
