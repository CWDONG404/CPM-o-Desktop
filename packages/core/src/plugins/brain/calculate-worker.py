#!/usr/bin/env python3
"""Restricted expression worker for the calculate tool.

relativedelta / MO-SU come from python-dateutil when it is importable and from the
builtin implementation below otherwise, so the calculator gives the same answers on
any Python >= 3.9 (python-dateutil is not a hard dependency).
"""

from __future__ import annotations

import ast
import calendar
import datetime
import json
import math
import operator
import site
import sys
from decimal import Decimal, DivisionByZero, InvalidOperation, localcontext
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def load_dateutil_relativedelta():
    """python-dateutil's relativedelta module, or None when it is missing or broken."""
    try:
        import dateutil.relativedelta as module

        return module
    except Exception:
        pass
    # The worker runs with python -I, which intentionally omits user site-packages.
    # Add only Python's own user-site directory so an installed python-dateutil
    # remains available without inheriting PYTHONPATH or the caller's cwd.
    try:
        site.addsitedir(site.getusersitepackages())
        import dateutil.relativedelta as module

        return module
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Builtin relativedelta: an independent implementation of python-dateutil 2.9's
# relativedelta / weekday semantics (constructor arguments, the two-date
# difference, arithmetic with date/datetime/timedelta/relativedelta, negation,
# abs, scaling, equality). The class names match dateutil's so TypeError
# messages read the same with either implementation.
# ---------------------------------------------------------------------------


class weekday:  # noqa: N801 - same name as dateutil's class
    __slots__ = ("weekday", "n")

    def __init__(self, weekday, n=None):
        self.weekday = weekday
        self.n = n

    def __call__(self, n):
        if n == self.n:
            return self
        return self.__class__(self.weekday, n)

    def __eq__(self, other):
        try:
            if self.weekday != other.weekday or self.n != other.n:
                return False
        except AttributeError:
            return False
        return True

    def __ne__(self, other):
        return not (self == other)

    def __hash__(self):
        return hash((self.weekday, self.n))

    def __repr__(self):
        name = ("MO", "TU", "WE", "TH", "FR", "SA", "SU")[self.weekday]
        return name if not self.n else "%s(%+d)" % (name, self.n)


BUILTIN_WEEKDAYS = tuple(weekday(index) for index in range(7))
# Cumulative day counts of a non-leap year (yearday / nlyearday -> month + day).
YEARDAY_MONTH_ENDS = (31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 366)
RELATIVE_FIELDS = ("years", "months", "days", "hours", "minutes", "seconds", "microseconds")
ABSOLUTE_FIELDS = ("year", "month", "day", "weekday", "hour", "minute", "second", "microsecond")


def sign_of(value):
    return int(math.copysign(1, value))


class relativedelta:  # noqa: N801 - same name as dateutil's class
    def __init__(
        self,
        dt1=None,
        dt2=None,
        years=0,
        months=0,
        days=0,
        leapdays=0,
        weeks=0,
        hours=0,
        minutes=0,
        seconds=0,
        microseconds=0,
        year=None,
        month=None,
        day=None,
        weekday=None,
        yearday=None,
        nlyearday=None,
        hour=None,
        minute=None,
        second=None,
        microsecond=None,
    ):
        if dt1 and dt2:
            if not (isinstance(dt1, datetime.date) and isinstance(dt2, datetime.date)):
                raise TypeError("relativedelta only diffs datetime/date")
            # One date and one datetime: compare both as datetimes.
            if isinstance(dt1, datetime.datetime) != isinstance(dt2, datetime.datetime):
                if not isinstance(dt1, datetime.datetime):
                    dt1 = datetime.datetime.fromordinal(dt1.toordinal())
                elif not isinstance(dt2, datetime.datetime):
                    dt2 = datetime.datetime.fromordinal(dt2.toordinal())
            for name in RELATIVE_FIELDS:
                setattr(self, name, 0)
            self.leapdays = 0
            for name in ABSOLUTE_FIELDS:
                setattr(self, name, None)
            self._has_time = 0
            # Whole months first, then step back while the month offset overshoots dt1.
            months = (dt1.year - dt2.year) * 12 + (dt1.month - dt2.month)
            self._set_months(months)
            moved = self.__radd__(dt2)
            if dt1 < dt2:
                overshot, step = operator.gt, 1
            else:
                overshot, step = operator.lt, -1
            while overshot(dt1, moved):
                months += step
                self._set_months(months)
                moved = self.__radd__(dt2)
            # The rest is an exact timedelta (days are carried out of seconds by _fix).
            rest = dt1 - moved
            self.seconds = rest.seconds + rest.days * 86400
            self.microseconds = rest.microseconds
        else:
            if any(value is not None and value != int(value) for value in (years, months)):
                raise ValueError("Non-integer years and months are ambiguous and not currently supported.")
            self.years = int(years)
            self.months = int(months)
            self.days = days + weeks * 7
            self.leapdays = leapdays
            self.hours = hours
            self.minutes = minutes
            self.seconds = seconds
            self.microseconds = microseconds
            self.year = year
            self.month = month
            self.day = day
            self.hour = hour
            self.minute = minute
            self.second = second
            self.microsecond = microsecond
            # dateutil only warns about fractional absolute values; evaluate the same
            # check so unsupported argument types fail the same way.
            any(value is not None and int(value) != value for value in (year, month, day, hour, minute, second, microsecond))
            self.weekday = BUILTIN_WEEKDAYS[weekday] if isinstance(weekday, int) else weekday
            target = 0
            if nlyearday:
                target = nlyearday
            elif yearday:
                target = yearday
                if yearday > 59:
                    self.leapdays = -1
            if target:
                for index, month_end in enumerate(YEARDAY_MONTH_ENDS):
                    if target <= month_end:
                        self.month = index + 1
                        self.day = target if index == 0 else target - YEARDAY_MONTH_ENDS[index - 1]
                        break
                else:
                    raise ValueError("invalid year day (%d)" % target)
        self._fix()

    def _fix(self):
        # Carry overflow upward: microseconds -> seconds -> minutes -> hours -> days, months -> years.
        for small, large, limit, base in (
            ("microseconds", "seconds", 999999, 1000000),
            ("seconds", "minutes", 59, 60),
            ("minutes", "hours", 59, 60),
            ("hours", "days", 23, 24),
        ):
            value = getattr(self, small)
            if abs(value) > limit:
                sign = sign_of(value)
                carry, rest = divmod(value * sign, base)
                setattr(self, small, rest * sign)
                setattr(self, large, getattr(self, large) + carry * sign)
        if abs(self.months) > 11:
            sign = sign_of(self.months)
            carry, rest = divmod(self.months * sign, 12)
            self.months = rest * sign
            self.years += carry * sign
        has_time = (
            self.hours
            or self.minutes
            or self.seconds
            or self.microseconds
            or self.hour is not None
            or self.minute is not None
            or self.second is not None
            or self.microsecond is not None
        )
        self._has_time = 1 if has_time else 0

    def _set_months(self, months):
        self.months = months
        if abs(self.months) > 11:
            sign = sign_of(self.months)
            carry, rest = divmod(self.months * sign, 12)
            self.months = rest * sign
            self.years = carry * sign
        else:
            self.years = 0

    def _copy(self, **changes):
        fields = {name: getattr(self, name) for name in RELATIVE_FIELDS + ABSOLUTE_FIELDS}
        fields["leapdays"] = self.leapdays
        fields.update(changes)
        return self.__class__(**fields)

    def _merged(self, other, combine, leapdays):
        """Field-wise combination with another relativedelta; absolute fields prefer `other`."""
        fields = {name: combine(getattr(self, name), getattr(other, name)) for name in RELATIVE_FIELDS}
        for name in ABSOLUTE_FIELDS:
            preferred, fallback = getattr(other, name), getattr(self, name)
            fields[name] = preferred if preferred is not None else fallback
        return self.__class__(leapdays=leapdays, **fields)

    def __add__(self, other):
        if isinstance(other, relativedelta):
            return self._merged(other, lambda mine, theirs: theirs + mine, other.leapdays or self.leapdays)
        if isinstance(other, datetime.timedelta):
            return self._copy(
                days=self.days + other.days,
                seconds=self.seconds + other.seconds,
                microseconds=self.microseconds + other.microseconds,
            )
        if not isinstance(other, datetime.date):
            return NotImplemented
        if self._has_time and not isinstance(other, datetime.datetime):
            other = datetime.datetime.fromordinal(other.toordinal())
        year = (self.year or other.year) + self.years
        month = self.month or other.month
        if self.months:
            month += self.months
            if month > 12:
                year += 1
                month -= 12
            elif month < 1:
                year -= 1
                month += 12
        # Month-end clamp: Jan 31 + 1 month -> Feb 28/29.
        day = min(calendar.monthrange(year, month)[1], self.day or other.day)
        replace = {"year": year, "month": month, "day": day}
        for name in ("hour", "minute", "second", "microsecond"):
            value = getattr(self, name)
            if value is not None:
                replace[name] = value
        days = self.days
        if self.leapdays and month > 2 and calendar.isleap(year):
            days += self.leapdays
        result = other.replace(**replace) + datetime.timedelta(
            days=days,
            hours=self.hours,
            minutes=self.minutes,
            seconds=self.seconds,
            microseconds=self.microseconds,
        )
        if self.weekday:
            target, nth = self.weekday.weekday, self.weekday.n or 1
            jump = (abs(nth) - 1) * 7
            if nth > 0:
                jump += (7 - result.weekday() + target) % 7
            else:
                jump += (result.weekday() - target) % 7
                jump *= -1
            result += datetime.timedelta(days=jump)
        return result

    def __radd__(self, other):
        return self.__add__(other)

    def __rsub__(self, other):
        return self.__neg__().__radd__(other)

    def __sub__(self, other):
        if not isinstance(other, relativedelta):
            return NotImplemented
        fields = {name: getattr(self, name) - getattr(other, name) for name in RELATIVE_FIELDS}
        for name in ABSOLUTE_FIELDS:
            preferred, fallback = getattr(self, name), getattr(other, name)
            fields[name] = preferred if preferred is not None else fallback
        return self.__class__(leapdays=self.leapdays or other.leapdays, **fields)

    def __abs__(self):
        return self._copy(**{name: abs(getattr(self, name)) for name in RELATIVE_FIELDS})

    def __neg__(self):
        return self._copy(**{name: -getattr(self, name) for name in RELATIVE_FIELDS})

    def __bool__(self):
        return any(getattr(self, name) for name in RELATIVE_FIELDS) or bool(self.leapdays) or any(
            getattr(self, name) is not None for name in ABSOLUTE_FIELDS
        )

    def __mul__(self, other):
        try:
            factor = float(other)
        except TypeError:
            return NotImplemented
        return self._copy(**{name: int(getattr(self, name) * factor) for name in RELATIVE_FIELDS})

    __rmul__ = __mul__

    def __truediv__(self, other):
        try:
            reciprocal = 1 / float(other)
        except TypeError:
            return NotImplemented
        return self.__mul__(reciprocal)

    def __eq__(self, other):
        if not isinstance(other, relativedelta):
            return NotImplemented
        if self.weekday or other.weekday:
            if not self.weekday or not other.weekday:
                return False
            if self.weekday.weekday != other.weekday.weekday:
                return False
            first, second = self.weekday.n, other.weekday.n
            if first != second and not ((not first or first == 1) and (not second or second == 1)):
                return False
        return all(getattr(self, name) == getattr(other, name) for name in RELATIVE_FIELDS) and (
            self.leapdays == other.leapdays
            and all(getattr(self, name) == getattr(other, name) for name in ABSOLUTE_FIELDS if name != "weekday")
        )

    def __ne__(self, other):
        return not self.__eq__(other)

    def __hash__(self):
        return hash(
            (self.weekday,)
            + tuple(getattr(self, name) for name in RELATIVE_FIELDS)
            + (self.leapdays,)
            + tuple(getattr(self, name) for name in ABSOLUTE_FIELDS if name != "weekday")
        )

    def __repr__(self):
        parts = ["%s=%+g" % (name, getattr(self, name)) for name in RELATIVE_FIELDS[:3] if getattr(self, name)]
        if self.leapdays:
            parts.append("leapdays=%+g" % self.leapdays)
        parts += ["%s=%+g" % (name, getattr(self, name)) for name in RELATIVE_FIELDS[3:] if getattr(self, name)]
        parts += ["%s=%r" % (name, getattr(self, name)) for name in ABSOLUTE_FIELDS if getattr(self, name) is not None]
        return "relativedelta(%s)" % ", ".join(parts)


DATEUTIL_RELATIVEDELTA = load_dateutil_relativedelta()
if DATEUTIL_RELATIVEDELTA is not None:
    RELATIVEDELTA_IMPLEMENTATION = "dateutil"
    RelativeDelta = DATEUTIL_RELATIVEDELTA.relativedelta
    MO, TU, WE, TH, FR, SA, SU = (DATEUTIL_RELATIVEDELTA.MO, DATEUTIL_RELATIVEDELTA.TU, DATEUTIL_RELATIVEDELTA.WE,
                                  DATEUTIL_RELATIVEDELTA.TH, DATEUTIL_RELATIVEDELTA.FR, DATEUTIL_RELATIVEDELTA.SA,
                                  DATEUTIL_RELATIVEDELTA.SU)
else:
    RELATIVEDELTA_IMPLEMENTATION = "builtin"
    RelativeDelta = relativedelta
    MO, TU, WE, TH, FR, SA, SU = BUILTIN_WEEKDAYS


class CalculateError(Exception):
    def __init__(self, code: str, message: str, position: int | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.position = position


def make_relativedelta(*args, **kwargs):
    value = RelativeDelta(*args, **kwargs)
    value._cpm_anchored = len(args) >= 2
    return value


def decimal_round(value, ndigits=None):
    if ndigits is None:
        return round(value)
    if isinstance(ndigits, Decimal):
        if ndigits != ndigits.to_integral_value():
            raise CalculateError("type_error", "round ndigits must be an integer.")
        ndigits = int(ndigits)
    return round(value, ndigits)


ALLOWED_NAMES = {
    "Decimal": Decimal,
    "abs": abs,
    "min": min,
    "max": max,
    "round": decimal_round,
    "math": math,
    "datetime": datetime,
    "zoneinfo": sys.modules["zoneinfo"],
    "relativedelta": make_relativedelta,
    "MO": MO,
    "TU": TU,
    "WE": WE,
    "TH": TH,
    "FR": FR,
    "SA": SA,
    "SU": SU,
    "True": True,
    "False": False,
}

ALLOWED_ATTRIBUTES = {
    "math": {name for name in dir(math) if not name.startswith("_")},
    "datetime": {"date", "datetime", "time", "timedelta", "timezone"},
    "zoneinfo": {"ZoneInfo"},
}

ALLOWED_TYPE_ATTRIBUTES = {
    "datetime.date": {"today", "fromisoformat"},
    "datetime.datetime": {"now", "today", "fromisoformat", "fromtimestamp", "strptime", "combine"},
}

ALLOWED_VALUE_ATTRIBUTES = {
    "astimezone",
    "date",
    "time",
    "timetz",
    "weekday",
    "isoweekday",
    "isoformat",
    "replace",
    "total_seconds",
    "year",
    "month",
    "day",
    "hour",
    "minute",
    "second",
    "days",
    "seconds",
}

NATIVE_NUMBER_CALLS = {
    "datetime.date",
    "datetime.datetime",
    "datetime.time",
    "datetime.timedelta",
    "datetime.timezone",
    "relativedelta",
}

ALLOWED_NODES = (
    ast.Expression,
    ast.Constant,
    ast.Name,
    ast.Load,
    ast.BinOp,
    ast.UnaryOp,
    ast.BoolOp,
    ast.Compare,
    ast.Call,
    ast.Attribute,
    ast.keyword,
    ast.List,
    ast.Tuple,
    ast.Add,
    ast.Sub,
    ast.Mult,
    ast.Div,
    ast.FloorDiv,
    ast.Mod,
    ast.Pow,
    ast.USub,
    ast.UAdd,
    ast.Not,
    ast.And,
    ast.Or,
    ast.Eq,
    ast.NotEq,
    ast.Lt,
    ast.LtE,
    ast.Gt,
    ast.GtE,
)


class DecimalTransformer(ast.NodeTransformer):
    def visit_Call(self, node: ast.Call):
        path = attribute_path(node.func)
        if path in NATIVE_NUMBER_CALLS:
            # datetime/dateutil constructors require native ints. Their nested
            # calls (for example ZoneInfo) contain no arithmetic literals.
            return node
        if path == "round":
            node.func = self.visit(node.func)
            if node.args:
                node.args[0] = self.visit(node.args[0])
            node.keywords = [self.visit(keyword) for keyword in node.keywords]
            return node
        return self.generic_visit(node)

    def visit_Constant(self, node: ast.Constant):
        if isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
            return ast.copy_location(
                ast.Call(func=ast.Name(id="Decimal", ctx=ast.Load()), args=[ast.Constant(str(node.value))], keywords=[]),
                node,
            )
        return node


def attribute_path(node: ast.AST) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        parent = attribute_path(node.value)
        return f"{parent}.{node.attr}" if parent is not None else None
    return None


def validate(tree: ast.AST) -> None:
    for node in ast.walk(tree):
        if not isinstance(node, ALLOWED_NODES):
            raise CalculateError("forbidden_construct", f"Unsupported expression element: {type(node).__name__}.")
        if isinstance(node, ast.Name) and node.id not in ALLOWED_NAMES:
            raise CalculateError("unknown_name", f"Unknown name: {node.id}.", getattr(node, "col_offset", None))
        if isinstance(node, ast.Attribute):
            path = attribute_path(node)
            parent_path = attribute_path(node.value)
            module_allowed = (
                isinstance(node.value, ast.Name)
                and node.attr in ALLOWED_ATTRIBUTES.get(node.value.id, set())
            )
            type_allowed = parent_path in ALLOWED_TYPE_ATTRIBUTES and node.attr in ALLOWED_TYPE_ATTRIBUTES[parent_path]
            value_allowed = not isinstance(node.value, (ast.Name, ast.Attribute)) and node.attr in ALLOWED_VALUE_ATTRIBUTES
            if not (module_allowed or type_allowed or value_allowed):
                raise CalculateError("forbidden_attribute", f"Attribute is not allowed: {path or node.attr}.")
        if isinstance(node, ast.Pow):
            parent = next((item for item in ast.walk(tree) if isinstance(item, ast.BinOp) and item.op is node), None)
            if parent is not None and isinstance(parent.right, ast.Constant) and abs(float(parent.right.value)) > 1000:
                raise CalculateError("result_out_of_range", "Exponent is too large.")


def decimal_text(value: Decimal) -> str:
    if not value.is_finite():
        raise CalculateError("result_out_of_range", "Result is not finite.")
    absolute = abs(value)
    if absolute > Decimal("1e15") or (absolute != 0 and absolute < Decimal("1e-300")):
        raise CalculateError("result_out_of_range", "Result is outside the supported numeric range.")
    text = format(value.normalize(), "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return "0" if text in {"", "-0"} else text


def date_fields(value: datetime.date) -> dict:
    return {
        "weekday": value.isoweekday(),
        "weekday_name": value.strftime("%A").lower(),
        "is_weekend": value.isoweekday() >= 6,
        "is_leap_year": calendar.isleap(value.year),
        "days_in_month": calendar.monthrange(value.year, value.month)[1],
    }


def serialize(value):
    if isinstance(value, bool):
        return {"type": "boolean", "value": value}
    if isinstance(value, int):
        value = Decimal(value)
    if isinstance(value, float):
        value = Decimal(str(value))
        approximate = True
    else:
        approximate = False
    if isinstance(value, Decimal):
        text = decimal_text(value)
        display_value = value.quantize(Decimal("0.000001")) if value.as_tuple().exponent < -6 else value
        return {
            "type": "number",
            "value": text,
            "display": decimal_text(display_value),
            "approximate": approximate,
        }
    if isinstance(value, datetime.datetime):
        if value.tzinfo is None or value.utcoffset() is None:
            raise CalculateError("naive_datetime", "Datetime results must include timezone information.")
        offset = value.strftime("%z")
        offset = f"{offset[:3]}:{offset[3:]}"
        return {
            "type": "datetime",
            "iso": value.isoformat(),
            "timezone": getattr(value.tzinfo, "key", str(value.tzinfo)),
            "utc_offset": offset,
            "date": value.date().isoformat(),
            "time": value.time().isoformat(),
            **date_fields(value.date()),
        }
    if isinstance(value, datetime.date):
        return {"type": "date", "iso": value.isoformat(), **date_fields(value)}
    if isinstance(value, datetime.timedelta):
        total = Decimal(value.days * 86400 + value.seconds) + Decimal(value.microseconds) / Decimal(1_000_000)
        seconds = abs(int(total))
        days, remainder = divmod(seconds, 86400)
        hours, remainder = divmod(remainder, 3600)
        minutes, secs = divmod(remainder, 60)
        sign = "-" if total < 0 else ""
        return {
            "type": "duration",
            "iso": f"{sign}P{days}D" if remainder == 0 else f"{sign}P{days}DT{hours}H{minutes}M{secs}S",
            "total_seconds": decimal_text(total),
            "days": -days if total < 0 else days,
            "hours": hours,
            "minutes": minutes,
            "seconds": secs,
            "display": " ".join(
                part
                for part in [
                    f"{sign}{days}d" if days else "",
                    f"{sign}{hours}h" if hours else "",
                    f"{sign}{minutes}m" if minutes else "",
                    f"{sign}{secs}s" if secs or not any((days, hours, minutes)) else "",
                ]
                if part
            ),
            "approximate": False,
        }
    if isinstance(value, RelativeDelta):
        parts = [
            f"{value.years}y" if value.years else "",
            f"{value.months}mo" if value.months else "",
            f"{value.days}d" if value.days else "",
            f"{value.hours}h" if value.hours else "",
            f"{value.minutes}m" if value.minutes else "",
            f"{value.seconds}s" if value.seconds else "",
        ]
        return {
            "type": "relative_duration",
            "years": value.years,
            "months": value.months,
            "days": value.days,
            "hours": value.hours,
            "minutes": value.minutes,
            "seconds": value.seconds,
            "display": " ".join(part for part in parts if part) or "0d",
            "anchored": bool(getattr(value, "_cpm_anchored", False)),
        }
    raise CalculateError("result_type_unsupported", f"Unsupported result type: {type(value).__name__}.")


def respond(read_request) -> dict:
    """One calculation: read the request, evaluate it, and fold every failure into the error shape."""
    try:
        request = read_request()
        if not isinstance(request, dict) or set(request) != {"expression"} or not isinstance(request["expression"], str):
            raise CalculateError("invalid_request", "The request must contain exactly one string field 'expression'.")
        expression = request["expression"]
        if not expression or len(expression) > 1024:
            raise CalculateError("invalid_expression", "Expression must contain 1 to 1024 characters.")
        try:
            tree = ast.parse(expression, mode="eval")
        except SyntaxError as error:
            raise CalculateError("invalid_expression", "Expression syntax is invalid.", error.offset)
        validate(tree)
        transformed = ast.fix_missing_locations(DecimalTransformer().visit(tree))
        with localcontext() as context:
            context.prec = 50
            value = eval(compile(transformed, "<calculate>", "eval"), {"__builtins__": {}}, ALLOWED_NAMES)
        return {"ok": True, "result": serialize(value)}
    except CalculateError as error:
        detail = {"code": error.code, "message": error.message}
        if error.position is not None:
            detail["position"] = max(0, error.position)
        return {"ok": False, "error": detail}
    except ZeroDivisionError:
        return {"ok": False, "error": {"code": "division_by_zero", "message": "Division by zero."}}
    except (DivisionByZero, InvalidOperation):
        return {"ok": False, "error": {"code": "invalid_argument", "message": "Invalid decimal operation."}}
    except ZoneInfoNotFoundError:
        return {"ok": False, "error": {"code": "unknown_timezone", "message": "Unknown timezone."}}
    except (OverflowError, TypeError, ValueError) as error:
        return {"ok": False, "error": {"code": "type_error", "message": str(error)[:200]}}
    except Exception:
        return {"ok": False, "error": {"code": "internal_error", "message": "Unexpected error."}}


# Self-check for the availability probe: month-end clamping exercises relativedelta,
# datetime arithmetic and date serialization in one expression.
PROBE_EXPRESSION = "datetime.date(2026,1,31) + relativedelta(months=1)"
PROBE_EXPECTED_ISO = "2026-02-28"


def probe() -> dict:
    """`--probe`: interpreter version, relativedelta implementation and a self-test result."""
    response = respond(lambda: {"expression": PROBE_EXPRESSION})
    result = response.get("result") if response.get("ok") else None
    dateutil_module = sys.modules.get("dateutil") if RELATIVEDELTA_IMPLEMENTATION == "dateutil" else None
    return {
        "ok": isinstance(result, dict) and result.get("iso") == PROBE_EXPECTED_ISO,
        "python": "%d.%d.%d" % tuple(sys.version_info[:3]),
        "relativedelta": RELATIVEDELTA_IMPLEMENTATION,
        "dateutil_version": getattr(dateutil_module, "__version__", None),
    }


def main() -> None:
    if sys.argv[1:] == ["--probe"]:
        output = probe()
    else:
        output = respond(lambda: json.load(sys.stdin))
    print(json.dumps(output, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
