import { viewerStylesheet } from "#viewer-stylesheet";

import { sourceStylesheet } from "./source-highlighting.ts";

export const sourceViewStylesheet = `${sourceStylesheet}\n${viewerStylesheet}`;
