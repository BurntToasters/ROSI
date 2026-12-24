interface UpdateProgressData {
  bytesPerSecond: number;
  percent: number;
  total: number;
  transferred: number;
}

export function formatUpdateProgressInfo(
  data: UpdateProgressData,
  formatBytes: (bytes: number) => string
) {
  const speed = formatBytes(data.bytesPerSecond) + '/s';
  const downloaded = formatBytes(data.transferred);
  // A total of 0 means the server sent no Content-Length: show what arrived and the speed.
  if (data.total <= 0) {
    return `${downloaded} (${speed})`;
  }
  const total = formatBytes(data.total);
  return `${downloaded} / ${total} (${speed}) - ${Math.round(data.percent)}%`;
}
