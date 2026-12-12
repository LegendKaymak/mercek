// The app's icon: a lens. Inlined as a data URI because the app is one self-contained file.
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
  '<rect width="64" height="64" rx="15" fill="#17181b"/>' +
  '<circle cx="32" cy="32" r="18.5" fill="none" stroke="#ff7a1a" stroke-width="7"/>' +
  '<circle cx="32" cy="32" r="7.5" fill="#ff7a1a"/>' +
  '<circle cx="24.5" cy="24.5" r="3.4" fill="#fff"/>' +
  '</svg>';

export const FAVICON = 'data:image/svg+xml,' + encodeURIComponent(SVG);
