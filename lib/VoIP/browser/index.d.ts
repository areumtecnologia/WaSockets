/// <reference types="node" />

export declare const BROWSER_ASSETS_DIR: string;
export declare const audioPipelinePath: string;
export declare const videoPipelinePath: string;
export declare const videoUtilsPath: string;
export declare const ASSET_MAP: Readonly<{
    "audio-pipeline.js": string;
    "video-pipeline.js": string;
    "video-utils.js": string;
}>;

export interface MountedBrowserAssets {
    basePath: string;
    scripts: string[];
}

export declare function mountVoipBrowserAssets(app: any, basePath?: string): MountedBrowserAssets;
