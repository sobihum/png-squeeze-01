# PNG Squeeze v2

Lossless PNG re-encoder for the make.fun bounty "Squeeze screenshots into the smallest PNG, 27 November 2026".

`main.ts` (Node 22, stdlib only) reads each screenshot at `/input/<id>/image.png` and writes a smaller lossless PNG to `/output/<id>/image.png`:

- own PNG decoder (inflate + unfilter to RGBA)
- per-image analysis: opaque? grey? distinct colours?
- colour-type reduction: palette (type 3) for ≤256 colours in by-count AND by-luminance order, grey (type 0), grey+alpha (type 4), RGB (type 2), RGBA (type 6) — screened by total PNG size including PLTE/tRNS overhead
- per-row filter search: minsum, distinct-pairs, brute-force (real zlib cost per row), and fixed filters — screened with zlib level 6
- custom optimal-parse DEFLATE: LZ77 hash chains (adaptive chain limit) + DP optimal parsing over non-dominated (length, distance) candidates + dynamic Huffman per block (length-limited via package-merge), with zlib level 9 fallback — the smaller of the two wins per image
- own chunk writer (CRC32) and a round-trip decode check of every output

Deterministic: no clock, no randomness, no environment input beyond the input/output directory paths — two runs write byte-identical files.

Practice score (local, kit scorer): **720.872** with the default configuration (chain 256, 3 cost iterations, 256 KiB blocks) in ~47 s on the build VM; **716.797** in ~30 s with the safe configuration (chain 128, 2 iterations). Corpus mean over 13 generated sets (104 instances): **723.010** for the safe configuration. v1 scored 698.585.

[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/sobihum/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/sobihum/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Entry for [Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127) on make.fun.
