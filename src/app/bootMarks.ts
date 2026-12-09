export function markBootMilestone(name: string): void {
  try {
    performance.mark(`cc:${name}`);
  } catch {
    // A missing performance API must never affect boot.
  }
}
