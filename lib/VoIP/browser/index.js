"use strict";

Object.defineProperty(exports, "__esModule", { value: true });

const fs = require("fs");
const path = require("path");

const BROWSER_ASSETS_DIR = path.resolve(__dirname);
const audioPipelinePath = path.join(BROWSER_ASSETS_DIR, "audio-pipeline.js");
const videoPipelinePath = path.join(BROWSER_ASSETS_DIR, "video-pipeline.js");
const videoUtilsPath = path.resolve(__dirname, "..", "utils", "video.js");

const ASSET_MAP = Object.freeze({
    "audio-pipeline.js": audioPipelinePath,
    "video-pipeline.js": videoPipelinePath,
    "video-utils.js": videoUtilsPath,
});

/**
 * Mounts WaSockets VoIP browser pipeline scripts on an Express app/router.
 * Exposes:
 *   - <basePath>/video-utils.js
 *   - <basePath>/audio-pipeline.js
 *   - <basePath>/video-pipeline.js
 *
 * @param {Object} app - Express app or router with app.get()
 * @param {string} [basePath='/wasockets-voip']
 */
function mountVoipBrowserAssets(app, basePath = "/wasockets-voip") {
    if (!app || typeof app.get !== "function") {
        throw new Error("mountVoipBrowserAssets requires an Express app or router with get().");
    }
    const cleanBase = String(basePath || "/wasockets-voip").replace(/\/+$/, "");

    for (const [fileName, filePath] of Object.entries(ASSET_MAP)) {
        app.get(`${cleanBase}/${fileName}`, (_req, res) => {
            res.setHeader("Content-Type", "application/javascript; charset=utf-8");
            res.setHeader("Cache-Control", "public, max-age=3600");
            fs.createReadStream(filePath).pipe(res);
        });
    }

    return {
        basePath: cleanBase,
        scripts: [
            `${cleanBase}/video-utils.js`,
            `${cleanBase}/audio-pipeline.js`,
            `${cleanBase}/video-pipeline.js`,
        ],
    };
}

module.exports = {
    BROWSER_ASSETS_DIR,
    audioPipelinePath,
    videoPipelinePath,
    videoUtilsPath,
    ASSET_MAP,
    mountVoipBrowserAssets,
};
