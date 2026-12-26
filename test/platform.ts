/** Makes `process.platform` read as `value` until the returned function is called. */
export function setPlatform(value: NodeJS.Platform): () => void {
  const real = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  Object.defineProperty(process, 'platform', { ...real, value });
  return () => Object.defineProperty(process, 'platform', real);
}
