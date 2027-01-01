import { createContext, useContext } from 'react';
import type { PlatformServices } from './types';
import { createWebPlatform } from './webPlatform';

export const PlatformContext = createContext<PlatformServices | null>(null);

let fallbackPlatform: PlatformServices | null = null;

function getFallbackPlatform(): PlatformServices {
  if (!fallbackPlatform) {
    fallbackPlatform = createWebPlatform();
  }
  return fallbackPlatform;
}

export function usePlatform(): PlatformServices {
  const ctx = useContext(PlatformContext);
  return ctx ?? getFallbackPlatform();
}
