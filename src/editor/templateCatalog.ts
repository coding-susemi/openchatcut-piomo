import templatesJson from '../../assets/templates/openchatcut-templates.json';
import socialShortsJson from '../../assets/templates/social-shorts-templates.json';
import kouboScenesJson from '../../assets/templates/koubo-scenes-templates.json';
import type { Tpl } from '../types';

// The template library, split out of initial.ts so importing the first-run demo
// seed no longer pulls this ~1.7 MB catalog into the startup path.
// 211 items (openchatcut-templates.json) + vertical screen self-media social-shorts (9:16)
// + Oral broadcast scenes koubo-scenes (background + characters through the window, both horizontal and vertical).
// The old koubo-dual preview is too rough and has been removed from the shelves. Please do not merge it again - koubo-scenes is a replacement.
export const TEMPLATES = [
  ...(templatesJson as Tpl[]),
  ...(socialShortsJson as Tpl[]),
  ...(kouboScenesJson as Tpl[]),
];
