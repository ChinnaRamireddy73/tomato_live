import { copyFile, mkdir } from 'node:fs/promises';
import { URL } from 'node:url';

const source = new URL('../src/web/index.html', import.meta.url);
const destinationDirectory = new URL('../dist/web/', import.meta.url);
const destination = new URL('index.html', destinationDirectory);

await mkdir(destinationDirectory, { recursive: true });
await copyFile(source, destination);
