/** True for embedded images and ones from the app itself (`/…`), which tell nobody that they were shown. */
export function loadsWithoutNetwork(src: string): boolean {
  if (/^data:image\//i.test(src)) return true;
  return /^\/(?![\\/])/.test(src);
}
