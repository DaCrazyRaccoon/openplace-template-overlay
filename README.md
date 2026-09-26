# openplace Template Overlay

A template overlay and image-preparation userscript for openplace.

> Important: This userscript runs only on `https://openplace.live/beta*`. It does not run on the main openplace site.

## What it does

- Adds image templates over the openplace beta map.
- Moves, resizes, locks, reorders, hides, and changes template opacity.
- Opens an image editor with palette selection, dithering, preview zoom, resize sampling, and saved presets.
- Supports large source images while using a safe working resolution for browser stability.
- Shows upload progress and clear upload errors.
- Uses the selected map pixel as the placement point when adding an image.
- Includes a selected-color setting for locked templates.
- Includes error comparison, easy paint, coordinate jump/copy, painted-area download, keyboard panning, and template share codes

## Install

1. Install a userscript manager for your browser.
2. Open [openplace-Template-Overlay.user.js](./openplace-Template-Overlay.user.js).
3. Select **Raw** on GitHub.
4. Let your userscript manager install the script.
5. Open `https://openplace.live/beta`.

Only install userscripts from sources you trust.

### Chrome, Brave, Chromium, and Opera

Install [Violentmonkey](https://violentmonkey.github.io/get-it/) or [Tampermonkey](https://www.tampermonkey.net/index.php?browser=chrome&locale=en). Then open the production script's Raw link and confirm the installation.

### Microsoft Edge

Install [Violentmonkey from Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/violentmonkey/eeagobfjdenkkddmbclomhiblgggliao) or [Tampermonkey for Edge](https://www.tampermonkey.net/index.php?browser=edge&locale=en). Then open the production script's Raw link and confirm the installation.

### Firefox

Install [Violentmonkey from Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/violentmonkey/) or [Tampermonkey for Firefox](https://addons.mozilla.org/en-US/firefox/addon/tampermonkey/). Then open the production script's Raw link and confirm the installation.

### Safari

Install [Tampermonkey for Safari](https://www.tampermonkey.net/index.php?browser=safari&locale=en) from the App Store, then open the production script's Raw link and confirm the installation.

## Use

1. Open the **Templates** panel from the button in the lower-left corner.
2. Select **Add image**, or drag an image onto the page. Aseprite files (`.ase` / `.aseprite`) work too; a file with several layers asks whether to add each layer as its own template or one flattened template.
3. If a map pixel is selected first, the template starts with its top-left corner at that pixel.
4. Drag an unlocked template to move it, or use its handles to resize it. Lock it once it is aligned.
5. Expand a template card for its per-template controls.
6. To show one paint color only on locked templates, select a color in the openplace palette, then enable **Selected color mode** in Settings.

The image editor can convert an image to the openplace palette before adding it as a new template or replacing an existing template.

Keyboard: while the Templates panel is open (or the pointer is on its button), 1–9 jump to a template and - / + change the selected template's opacity. W, A, S, D and the arrow keys pan the map.

## The openplace app

The new openplace frontend bundles this script (embedded mode, with its own launcher and theme). When that app is served at a `/beta` URL, the userscript notices it and stays inactive, so only the app's copy runs. The app copy is a byte copy of a commit of this repository (see `scripts/sync-template-overlay.mjs` in the frontend repository).

## Share service

`share-service/` is the Cloudflare Worker behind the 10-character share codes. See `share-service/DEPLOY-NOTES.md`.

## License

MPL-2.0
