import { CodeMediaAdapter } from './code-media-adapter.js';
export class OfficeDocumentAdapter extends CodeMediaAdapter {
  readonly id = 'office';
  readonly supportedKinds = ['office-pdf', 'office-word', 'office-ppt', 'office-excel'] as const;
}
