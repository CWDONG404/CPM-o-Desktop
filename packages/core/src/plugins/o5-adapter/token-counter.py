"""JSON-lines text counter. Media stays in CPM-o Desktop; only text reaches this worker."""
import importlib.abc
import json
import sys
from importlib.resources.abc import Traversable

# minicpm-o5-sdk 0.0.6a1 still imports the alias removed in Python 3.14.
if not hasattr(importlib.abc, "Traversable"):
    importlib.abc.Traversable = Traversable

from minicpm_o5_sdk import load_builtin_o5_tokenizer
from minicpm_o5_sdk.tool_serializer import get_o5_tool_serializer
from minicpm_o5_sdk.tool_serializer.schema import OpenAIToolDefinition

tokenizer = load_builtin_o5_tokenizer()
serializer = get_o5_tool_serializer("minicpm4_xml")

for line in sys.stdin:
    request = json.loads(line)
    try:
        texts = request["texts"]
        if request.get("tools"):
            block = serializer.render_tool_system_block(
                [OpenAIToolDefinition.model_validate(tool) for tool in request["tools"]]
            )
            texts = texts + [block.preamble, block.definitions, block.guidelines]
        tokens = sum(len(tokenizer.encode_ordinary(text)) for text in texts)
        print(json.dumps({"id": request["id"], "tokens": tokens}), flush=True)
    except Exception:
        print(json.dumps({"id": request["id"], "error": "tokenization_failed"}), flush=True)
