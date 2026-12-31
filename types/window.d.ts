// What the site's plain scripts put on `window` for each other, as far as the
// checked ones use it.
interface Window {
  ShelfScan: typeof import("../site/shelf-scan.js");
  splitSpines: any;
  Ean13: any;
  BarcodeDetector: any;
  Tesseract: any;
}
