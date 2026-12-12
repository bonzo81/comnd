export function remoteChildPath(parent: string, name: string): string {
  return `${parent.endsWith("/") ? parent : `${parent}/`}${name}`;
}
