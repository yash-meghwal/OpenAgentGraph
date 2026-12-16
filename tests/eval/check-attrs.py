"""Evaluator only: python -I -B check-attrs.py TASK SNAPSHOT."""
import sys
import unicodedata
from pathlib import Path

if not __debug__:
    raise RuntimeError("Assertions must be enabled")
task, root = sys.argv[1:]
src = (Path(root) / "src").resolve()
sys.path.insert(0, str(src))
import attr
import attrs

for module in (attr, attrs):
    assert Path(module.__file__).resolve().is_relative_to(src)

if task == "attrs-1417":
    def transform(cls, fields):
        yield from (f for f in fields if f.name != "ignored")

    @attr.s(field_transformer=transform)
    class Invoice:
        total = attr.ib()
        ignored = attr.ib(default=99)
        code = attr.ib(default="USD")

    assert [f.name for f in attr.fields(Invoice)] == ["total", "code"]
    assert attr.asdict(Invoice(3)) == {"total": 3, "code": "USD"}
    assert Invoice(5, code="INR").code == "INR"

elif task == "attrs-1406":
    for name, field in [("Record", "count"), ("Ä", "ß"), ("Kelvin", "Ａ")]:
        cls = attr.make_class(name, [field])
        assert cls.__name__ == unicodedata.normalize("NFKC", name)
        key = unicodedata.normalize("NFKC", field)
        assert getattr(cls(**{key: 7}), key) == 7

elif task == "attrs-1592":
    events = []

    def hook(obj, field, value):
        events.append((field.name, obj.quantity))
        yield value * 2
        events.append((field.name, obj.quantity))

    @attrs.define
    class Order:
        quantity: int = attrs.field(on_setattr=hook)
        price: int = attrs.field(on_setattr=lambda obj, field, v: v + 1)

    obj = Order(2, 7)
    assert not events and obj.quantity == 2 and obj.price == 7
    obj.quantity = 5
    assert obj.quantity == 10 and events == [("quantity", 2), ("quantity", 10)]
    obj.price = 3
    assert obj.price == 4

elif task == "attrs-1509":
    seen = []

    def transform(cls, fields):
        seen.extend(f.alias for f in fields)
        return [f.evolve(name=f.name + "_new") for f in fields]

    @attr.s(field_transformer=transform)
    class Account:
        _number = attr.ib()
        label = attr.ib(alias="display")
        amount = attr.ib()

    assert seen == ["number", "display", "amount"]
    item = Account(number_new=3, display="a", amount_new=2)
    assert (item._number_new, item.label_new, item.amount_new) == (3, "a", 2)

else:
    raise ValueError("Unknown task")

print("PASS", task)
