// EN dictionary assembly (single source of truth): files are divided into fields, key=Chinese original text, value=English.
// Each field file is filled exclusively by the corresponding scanning and swapping work line and does not touch each other to avoid merge conflicts.
import audio from './audio';
import captions from './captions';
import catalog from './catalog';
import chat from './chat';
import components from './components';
import editor from './editor';
import exportPanel from './exportPanel';
import fx from './fx';
import generate from './generate';
import gflow from './gflow';
import library from './library';
import media from './media';
import progress from './progress';
import review from './review';
import script from './script';
import settings from './settings';
import timeline from './timeline';
import topbar from './topbar';
import transcript from './transcript';

export const EN: Record<string, string> = Object.assign(
  {},
  audio, captions, catalog, chat, components, editor, exportPanel, fx, generate, gflow,
  library, media, progress, review, script, settings, timeline, topbar, transcript,
);
