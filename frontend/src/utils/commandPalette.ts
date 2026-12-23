import { isEncryptedPayloadFilename } from './e2ee.ts';
import { isPreviewableFile } from './filePreview.ts';

export interface PaletteVaultFile {
  name: string;
  size: number;
  path: string;
  isDirectory?: boolean;
}

export type CommandPaletteView =
  | { kind: 'root' }
  | { kind: 'vault-item'; file: PaletteVaultFile }
  | { kind: 'ring-picker' };

export type VaultItemActionKind =
  | 'decrypt'
  | 'download-raw'
  | 'browse-folder'
  | 'download-zip'
  | 'download'
  | 'preview';

export function shouldOpenVaultSubmenu(file: PaletteVaultFile): boolean {
  if (file.isDirectory) return true;
  if (isEncryptedPayloadFilename(file.name)) return true;
  return isPreviewableFile(file.name);
}

export function getVaultItemActionKinds(file: PaletteVaultFile): VaultItemActionKind[] {
  if (file.isDirectory) {
    return ['browse-folder', 'download-zip'];
  }
  if (isEncryptedPayloadFilename(file.name)) {
    return ['decrypt', 'download-raw'];
  }
  if (isPreviewableFile(file.name)) {
    return ['download', 'preview'];
  }
  return ['download'];
}

export function shouldPopPaletteView(
  view: CommandPaletteView,
  query: string
): boolean {
  return view.kind !== 'root' && query === '';
}

export function getVaultDownloadFilename(file: Pick<PaletteVaultFile, 'name' | 'isDirectory'>): string {
  return file.isDirectory ? `${file.name}.zip` : file.name;
}
