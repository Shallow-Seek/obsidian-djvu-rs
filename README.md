# DjVu Reader (djvu-rs) for Obsidian

Opens `.djvu` and `.djv` files in Obsidian with the
[djvu-rs](https://github.com/matyushkin/djvu-rs) decoder, compiled to
WebAssembly and bundled in `main.js`. Nothing is fetched at runtime.

The page's OCR text is laid over the scan word by word. Each word sits on the
box the text layer gives it and is stretched to that box, so a selection
highlights the words that are printed there, and copied text keeps its spaces
and line breaks.

- Continuous scrolling; pages are decoded as they come into view.
- Fit width, zoom in and out (also Ctrl+wheel), Go to page.
- Remembers each file's page and zoom.
- Inverts scans in a dark theme (can be turned off in the settings).

Not yet: table of contents, thumbnails, search inside the file.

## Build

```sh
npm install
npm run build
```

Copy `main.js`, `manifest.json` and `styles.css` to
`<vault>/.obsidian/plugins/djvu-rs-reader/`. Only one plugin can open `.djvu`
files: disable any other DjVu viewer first.

## For other plugins

The view's type is `djvu-rs-view`. It has `file`, `currentPage` (1-based) and
`engine.getPageText(page)`, which returns a promise of the page's OCR text.

## License

MIT. djvu-rs and the libraries it includes are credited in
`THIRD_PARTY_NOTICES`.
