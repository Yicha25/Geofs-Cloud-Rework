# GeoFS Raymarched Clouds

A browser userscript that replaces GeoFS's visible cloud cover with a world-space volumetric cloud raymarch. The cloud volume is reconstructed along camera rays, clipped against Cesium scene depth, and shaded in the 3D scene rather than drawn as a screen-space overlay.

## Features

- Several formations: mixed, cumulus, stratocumulus, cirrus-like, cumulonimbus, towering cumulus, and photo-style cumulus.
- Variable cloud tops, wind motion, lighting, and cloud shadows on the scene.
- Optional volumetric rain beneath the cloud layer.
- Photo-style cumulus uses an analytic thermal-plume model. Humidity and parcel buoyancy influence condensation and plume growth; small-scale noise only perturbs the edges.
- Uses GeoFS's real-time cloud coverage texture when available, with the coverage control as a fallback.
- A small settings panel with adjustable coverage, density, altitude, thickness, formation, rain, and raymarch quality.

## Installation

1. Install a userscript manager for your browser, such as Tampermonkey or Violentmonkey.
2. Create a new userscript in its dashboard.
3. Replace the editor contents with `GEOFS-Raymarched-Clouds.user.js` and save.
4. Open or refresh [GeoFS](https://www.geo-fs.com/).
5. Wait for the panel to report **World-space raymarch active**.

The script matches both `geo-fs.com` and `www.geo-fs.com`. It requires GeoFS's Cesium scene to be available.

## Controls

Press **Alt+H** to show or hide the settings panel.

| Setting | Description |
| --- | --- |
| Enable replacement clouds | Turns the raymarch on or off. The script restores the native cloud cover when disabled. |
| Coverage | Controls cloud coverage when a live weather coverage texture is unavailable or blended with the configured coverage. |
| Density | Adjusts volume opacity. |
| Cloud base | Sets the cloud base altitude in meters MSL. |
| Layer thickness | Sets the reference cloud-layer thickness. Convective formations can extend above it. |
| Rain intensity | Adjusts the rain effect; set to zero to disable it. |
| Formation | Selects the cloud-shape model. **Photo-style cumulus** uses the thermal-plume model. |
| Ray samples | Selects rendering quality: Fast (16), Balanced (32), Detailed (48), or Ultra (64). Higher settings cost more GPU time. |

Settings are saved in the browser's local storage.

## Notes and limitations

- The clouds are a raymarched volume in the 3D world, not a flat overlay or a collection of cloud meshes. As a post-process effect, the rendering cost depends on screen resolution and ray sample count.
- The thermal model is physics-inspired, not a time-stepped fluid simulation. GeoFS does not expose the full atmospheric temperature, humidity, and wind profiles needed for meteorological simulation, so the model uses simplified inputs and a prescribed wind.
- Cloud appearance and performance can vary with browser, GPU, and GeoFS changes. If performance is poor, choose **Fast** or **Balanced**.
- This userscript has not been validated across all browsers or GeoFS updates.

## Troubleshooting

- **Panel says “Waiting for GeoFS Cesium scene…”**: wait briefly after loading GeoFS. If it persists, refresh the page and check that the userscript manager enabled the script for the current site.
- **Low frame rate**: lower **Ray samples** and, if needed, reduce browser resolution.


I'm lazy to write readme.md, sooooo yea this readme.md is by AI
- **No live weather influence**: the script falls back to the panel's **Coverage** setting when it cannot access GeoFS's cloud coverage texture.

