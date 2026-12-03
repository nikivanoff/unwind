#!/usr/bin/env python3
"""Real bundled-model inference with outbound socket connections prohibited."""
import json, os, pathlib, socket, sys, threading
ROOT=pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'worker'))
os.environ['HF_HUB_OFFLINE']='1'
os.environ['HF_HUB_DISABLE_TELEMETRY']='1'
def blocked(*args,**kwargs):
    raise AssertionError('Outbound network connection attempted during local transcription')
socket.socket.connect=blocked
socket.socket.connect_ex=blocked
socket.create_connection=blocked
from audio import transcribe_local
fixture=pathlib.Path(os.environ.get('PENDANT_SPEECH_FIXTURE','/tmp/pendant-local-test.wav'))
profile=os.environ.get('PENDANT_RESOURCE_PROFILE','manual')
result=transcribe_local(fixture.read_bytes(),str(ROOT/'runtime/models/tiny'),'en',threading.Event(),lambda p:None,profile)
text=' '.join(s['text'] for s in result['segments'])
assert result['duration']>0 and result['segments'], 'No transcript produced'
assert 'local' in text.lower() and 'computer' in text.lower(),text
assert result['resources']['resourceProfile']==profile
assert result['resources']['numWorkers']==1 and result['resources']['beamSize']==5
if profile=='background':
    assert result['resources']['cpuThreads']==1
print(json.dumps({'pass':True,'network':'socket connect blocked','model':'bundled tiny / CPU int8','duration':result['duration'],'resources':result['resources'],'transcript':text},indent=2))
