# PNG Squeeze v4

Lossless PNG re-encoder for the make.fun bounty "Squeeze screenshots into the smallest PNG, 27 November 2026".

`main.ts` (Node 22, stdlib only) reads each screenshot at `/input/<id>/image.png` and writes a smaller lossless PNG to `/output/<id>/image.png`:

- own PNG decoder (inflate + unfilter to RGBA)
- per-image analysis: opaque? grey? distinct colours?
- colour-type reduction: palette (type 3) for ≤256 colours in by-count AND by-luminance order, grey (type 0), grey+alpha (type 4), RGB (type 2), RGBA (type 6), tRNS-key for a single transparent colour — screened by total PNG size including PLTE/tRNS overhead
- per-row filter search: minsum, distinct-pairs, brute-force (real zlib cost per row), whole-image uniform filters, and 16-row band search — screened with zlib level 6, top candidates re-ranked with zlib level 9 (the per-row brute stream is always re-ranked: level 6 misranks it against uniform filters)
- custom optimal-parse DEFLATE: LZ77 hash chains (chain limit by stream size) with the chain walk run once per block and the candidate lists reused across passes + DP optimal parsing over non-dominated (length, distance) candidates + exact dynamic-Huffman cost per block (heap Huffman with overflow repair) over 3 cost-model passes, fixed 256 KiB blocks, with zlib level 9 fallback — the smaller of the two wins per image
- own chunk writer (CRC32) and a round-trip decode check of every output

Deterministic: no clock, no randomness, no environment input beyond the input/output directory paths — two runs write byte-identical files.

Practice score (local, kit scorer): **717,245** in ~23 s on the build VM (2 runs byte-identical). Corpus mean over 13 generated sets (104 instances): **723,502**. v2 scored 714,308 (practice) / 719,223 (corpus); v1 scored 698,585.

[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/sobihum/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/sobihum/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Entry for [Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127) on make.fun.
