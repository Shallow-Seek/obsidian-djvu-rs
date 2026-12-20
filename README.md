# DjVu Reader (djvu-rs) for Obsidian

Opens `.djvu` and `.djv` files in Obsidian with the
[djvu-rs](https://github.com/matyushkin/djvu-rs) decoder, compiled to
WebAssembly and bundled in `main.js`. Nothing is fetched at runtime.

## Why

Selecting text in a scanned DjVu book in Obsidian, with a viewer built on
DjVu.js. The highlight misses the printed words: it sits too high, stops
short, and runs off the end of the lines.

![Text selection in an Obsidian DjVu viewer built on DjVu.js: the highlight is misaligned with the words](docs/djvujs-selection.png)

The same page in [Thinread](https://github.com/Shallow-Seek/thinread), a
desktop reader that uses the djvu-rs crate. The highlight covers exactly the
selected words.

![The same selection in Thinread with djvu-rs: the highlight covers the words exactly](docs/thinread-selection.png)

This plugin brings djvu-rs into Obsidian to get the second result there.

## How it works

Selection works as in a native reader: a selection covers whole words, and
the highlight is drawn from each word's box in the file's text layer, so it
sits on the printed words. Copied text keeps its spaces and line breaks.

Pages are decoded only at a whole fraction or multiple of their own
resolution (for a 300 dpi scan: 100, 150, 300, 600 dpi…) and scaled to the
screen by the canvas. At other resolutions djvu-rs 0.46 draws the image a few
percent too large while the text boxes stay exact, so highlights drift off
the words.

- Continuous scrolling; pages are decoded as they come into view.
- A page box in the title bar, beside the zoom buttons: type a page and
  press Enter to go there.
- A sidebar (button at the far left of the title bar) with the file's table of contents and
  page thumbnails. The outline is read from the NAVM chunk by a TypeScript
  port of djvu-rs's BZZ decoder, since the WebAssembly build does not expose
  it.
- Search in the file's text (Ctrl/Cmd+F, /, or the search button): matches
  are highlighted on their words' boxes; Enter and Shift+Enter, or n and N,
  step through them. Case, accents and ligatures are ignored, and words
  hyphenated across a line end are found whole.
- Fit width, zoom in and out (also Ctrl+wheel), Go to page.
- Remembers each file's page and zoom.
- Links open at a page: `[[book.djvu#page=42]]`, or `{ page: 42 }` as the
  ephemeral state from another plugin.
- Inverts scans in a dark theme (can be turned off in the settings).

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
