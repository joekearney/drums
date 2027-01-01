import type { ReactNode } from 'react';
import { PlatformContext } from './platformContext';
import type { PlatformServices } from './types';

export interface PlatformProviderProps {
  readonly platform: PlatformServices;
  readonly children: ReactNode;
}

export function PlatformProvider({ platform, children }: PlatformProviderProps) {
  return <PlatformContext.Provider value={platform}>{children}</PlatformContext.Provider>;
}
