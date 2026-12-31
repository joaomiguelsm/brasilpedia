// Substitutos mínimos de @hatch/space-sdk/client para o site público:
// sem iframe da plataforma, sem safe-area do app e sem presença ao vivo.
import type { ReactNode } from "react";

export function SafeAreaTopScrim(_props: { backgroundColor?: string }) {
  return null;
}
export function useSpaceViewer(): { present: unknown[] } | null {
  return null;
}
export function HatchSpaceRoot({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
