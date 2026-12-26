# draw.io viewer

`viewer.cgz` is the unmodified `viewer-static.min.js` from [jgraph/drawio](https://github.com/jgraph/drawio) 30.0.4, compressed with `gzip -9 -n`. The `.cgz` extension stops servers from decompressing it in transit; `DrawioPreviewPane.tsx` decompresses it in the browser.

Copyright (c) JGraph Ltd. Licensed under Apache-2.0, see [LICENSE](LICENSE). The viewer bundles DOMPurify (Apache-2.0 or MPL-2.0) and pako (MIT and Zlib). No draw.io icon sets, stencils, or templates are included.

To update it, compress a newer official `viewer-static.min.js` the same way and change the version above.
