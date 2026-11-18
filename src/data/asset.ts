import {staticFile} from 'remotion';

// Art/audio arrive as remote https URLs on the web (YouTube / Last.fm),
// as same-origin /api/audio proxy URLs for streams, and as local public/
// paths in Remotion renders. Pass remotes and proxy paths through untouched;
// local paths keep the classic staticFile behavior.
export function resolveAsset(p: string): string {
  if (/^(https?:|data:|blob:|\/api\/)/.test(p)) return p;
  return staticFile(p);
}
