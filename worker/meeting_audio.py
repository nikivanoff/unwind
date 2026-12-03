"""PC meeting recordings: one stereo WAVE per part, microphone left, other apps right.

Each channel is transcribed on its own with the normal engine and the two
transcripts are merged by time, so every line says who spoke: "You" (the
microphone) or "Others" (what the PC played: the meeting app, a video...).
"""
import io
import wave

SPEAKERS = ('You', 'Others')


class SplitAudioError(ValueError):
    pass


def split_channels(data):
    """Two mono 16-bit WAVEs from a stereo 16-bit WAVE, or None for anything else."""
    try:
        with wave.open(io.BytesIO(data)) as source:
            if source.getnchannels() != 2 or source.getsampwidth() != 2:
                return None
            rate, frames = source.getframerate(), source.readframes(source.getnframes())
    except (wave.Error, EOFError):
        return None
    outputs = []
    for channel in (0, 1):
        mono = bytearray(len(frames) // 2)
        mono[0::2] = frames[channel * 2::4]
        mono[1::2] = frames[channel * 2 + 1::4]
        buffer = io.BytesIO()
        with wave.open(buffer, 'wb') as target:
            target.setnchannels(1)
            target.setsampwidth(2)
            target.setframerate(rate)
            target.writeframes(bytes(mono))
        outputs.append(buffer.getvalue())
    return outputs


def transcribe_split(data, model_path, language, cancel, progress, *args, transcribe, **kwargs):
    """Transcribe each channel and merge the segments by start time, labelled You / Others.

    A part that is not stereo is transcribed normally (no speaker labels).
    """
    channels = split_channels(data)
    if channels is None:
        return transcribe(data, model_path, language, cancel, progress, *args, **kwargs)
    merged, result = [], None
    for index, (mono, speaker) in enumerate(zip(channels, SPEAKERS)):
        def scaled(value, index=index):
            progress(min(0.99, (index + max(0.0, min(1.0, float(value)))) / 2))
        result = transcribe(mono, model_path, language, cancel, scaled, *args, **kwargs)
        merged.extend({**segment, 'speaker': speaker} for segment in result['segments'])
    merged.sort(key=lambda s: (s['start'], s['end']))
    progress(1.0)
    return {**result, 'segments': merged}
