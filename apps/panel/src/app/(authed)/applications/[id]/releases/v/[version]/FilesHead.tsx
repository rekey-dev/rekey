import * as React from 'react';
import { THead, TR, TH } from '@/components/Table';

export const FILE_COLUMNS = 6;

/** The header the version's files and the upload queue share. */
export function FilesHead(): React.JSX.Element {
  return (
    <THead>
      <TR>
        <TH>Platform</TH>
        <TH>File</TH>
        <TH align="right">Size</TH>
        <TH>Check</TH>
        <TH>Signature</TH>
        <TH align="right">
          <span className="sr-only">Actions</span>
        </TH>
      </TR>
    </THead>
  );
}
