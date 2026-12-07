let globalStream: MediaStream | null = null;

export async function getMicrophoneStream(): Promise<MediaStream> {
  const hasLiveTracks =
    globalStream !== null &&
    globalStream.active &&
    globalStream.getAudioTracks().some((track) => track.readyState === 'live');

  if (!hasLiveTracks) {
    releaseMicrophoneStream();
    globalStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  }
  return globalStream;
}

export function releaseMicrophoneStream(): void {
  if (globalStream) {
    globalStream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {}
    });
    globalStream = null;
  }
}
