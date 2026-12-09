import base64
import json
import sys
import time

import numpy as np
import soundcard as sc

SAMPLE_RATE = 24000
CHUNK_SECONDS = 0.5


def emit(payload):
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main():
    loopbacks = [m for m in sc.all_microphones(include_loopback=True) if m.isloopback]
    if not loopbacks:
        raise RuntimeError("No Windows loopback audio device was found")

    default_name = str(sc.default_speaker().name)
    microphone = next(
        (m for m in loopbacks if default_name in str(m.name)),
        loopbacks[0],
    )
    emit({"type": "ready", "device": str(microphone.name), "sampleRate": SAMPLE_RATE})

    frames = int(SAMPLE_RATE * CHUNK_SECONDS)
    while True:
        data = microphone.record(
            samplerate=SAMPLE_RATE,
            numframes=frames,
            channels=2,
        )
        mono = np.asarray(data, dtype=np.float32).mean(axis=1)
        mono = np.clip(mono, -1.0, 1.0)
        pcm = (mono * 32767.0).astype("<i2", copy=False)
        emit({
            "type": "audio",
            "sampleRate": SAMPLE_RATE,
            "data": base64.b64encode(pcm.tobytes()).decode("ascii"),
            "sentAt": int(time.time() * 1000),
        })


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception as error:
        emit({"type": "error", "message": str(error)})
        raise
