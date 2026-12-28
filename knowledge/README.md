# Optional knowledge library

The public edition ships an empty `manifest.yaml` and no book list. Nothing is downloaded or indexed on startup. This build has no interface for the library. Add your own permitted documents through the `/api/knowledge` routes (which answer `library_disabled` unless the library is enabled), or explicitly run ingestion after configuring a compatible embeddings provider. See [safety, privacy and limits](../docs/SECURITY-AND-PRIVACY.md) for limitations and disclosure of provider transfers.
