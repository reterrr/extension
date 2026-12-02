#!/usr/bin/env python3
"""Generate the shared geography catalog from GUS TERC and Eurostat NUTS data."""

import argparse
import csv
import hashlib
import json
import re
import unicodedata
from pathlib import Path


TERC_URL = (
    "https://eteryt.stat.gov.pl/eTeryt/rejestr_teryt/udostepnianie_danych/"
    "baza_teryt/uzytkownicy_indywidualni/pobieranie/pliki_pelne.aspx"
)
NUTS_URL = "https://gisco-services.ec.europa.eu/distribution/v2/nuts/geojson/"
TERC_TYPES = {
    "województwo": ("WOJEWODZTWO", 2),
    "powiat": ("POWIAT", 4),
    "miasto na prawach powiatu": ("MIASTO_NA_PRAWACH_POWIATU", 4),
    "miasto stołeczne, na prawach powiatu": ("MIASTO_NA_PRAWACH_POWIATU", 4),
    "gmina miejska": ("GMINA", 7),
    "gmina miejska, miasto stołeczne": ("GMINA", 7),
    "gmina wiejska": ("GMINA", 7),
    "gmina miejsko-wiejska": ("GMINA", 7),
}
OTHER_TERC_TYPES = {"miasto": "4", "obszar wiejski": "5", "dzielnica": "8", "delegatura": "9"}
MUNICIPALITY_KINDS = {"1": "miejska", "2": "wiejska", "3": "miejsko-wiejska"}
ENUM_TYPES = {
    "Polska": "POLSKA",
    "Wojewodztwo": "WOJEWODZTWO",
    "Podregion": "PODREGION",
    "Powiat": "POWIAT",
    "Gmina": "GMINA",
    "MiastoNaPrawachPowiatu": "MIASTO_NA_PRAWACH_POWIATU",
}


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read_terc(path):
    tables = {kind: {} for kind, _ in TERC_TYPES.values()}
    dates = set()
    seen = set()
    fields = ("WOJ", "POW", "GMI", "RODZ", "NAZWA", "NAZWA_DOD", "STAN_NA")
    with path.open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream, delimiter=";")
        if tuple(reader.fieldnames or ()) not in (fields, (*fields, "")):
            raise ValueError("Expected the full GUS TERC Urzędowy CSV header.")
        for row in reader:
            woj, powiat, gmina, rodz, name, kind, date = (row[key] for key in fields)
            if not name or not re.fullmatch(r"[0-9]{2}", woj) or (
                powiat and not re.fullmatch(r"[0-9]{2}", powiat)
            ) or (gmina and (not powiat or not re.fullmatch(r"[0-9]{2}", gmina))):
                raise ValueError(f"Invalid TERC row {reader.line_num}.")
            code = woj + powiat + gmina + rodz
            if code in seen:
                raise ValueError(f"Duplicate TERC identifier {code}.")
            seen.add(code)
            dates.add(date)
            if kind in OTHER_TERC_TYPES and gmina and rodz == OTHER_TERC_TYPES[kind]:
                continue
            unit_type, length = TERC_TYPES.get(kind, ("", 0))
            expected_rodz = {
                "gmina miejska": "1", "gmina miejska, miasto stołeczne": "1",
                "gmina wiejska": "2", "gmina miejsko-wiejska": "3",
            }.get(kind, "")
            if len(code) != length or rodz != expected_rodz:
                raise ValueError(f"Invalid TERC kind or code {code!r} ({kind!r}).")
            tables[unit_type][code] = name.lower() if length == 2 else name

    if len(dates) != 1 or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", next(iter(dates))):
        raise ValueError("Expected one TERC effective date (STAN_NA).")
    voivodeships = tables["WOJEWODZTWO"]
    counties = tables["POWIAT"] | tables["MIASTO_NA_PRAWACH_POWIATU"]
    if len(voivodeships) != 16 or not all(code[:2] in voivodeships for code in counties):
        raise ValueError("TERC voivodeship hierarchy is incomplete.")
    if not all(code[:4] in counties for code in tables["GMINA"]):
        raise ValueError("TERC county hierarchy is incomplete.")
    return tables, dates.pop()


def read_nuts(path, level):
    result = {}
    for feature in json.loads(path.read_text(encoding="utf-8"))["features"]:
        props = feature["properties"]
        if props["CNTR_CODE"] != "PL":
            continue
        code, name = props["NUTS_ID"], props["NUTS_NAME"]
        if (props["LEVL_CODE"] != level or not re.fullmatch(rf"PL[A-Z0-9]{{{level}}}", code)
                or code in result or not name):
            raise ValueError(f"Invalid NUTS {level} entry {code!r}.")
        result[code] = name
    return result


def nuts_subregions(regions, subregions, voivodeships):
    # NUTS 2024 divides the Mazowieckie voivodeship into two NUTS 2 regions.
    mazowieckie_regions = {"PL91": "Warszawski stołeczny", "PL92": "Mazowiecki regionalny"}
    by_name = {name.casefold(): code for code, name in voivodeships.items()}
    for code, name in sorted(subregions.items()):
        region_code = code[:4]
        region = regions[region_code]
        voivodeship = (
            by_name["mazowieckie"]
            if mazowieckie_regions.get(region_code) == region
            else by_name[region.casefold()]
        )
        yield [code, name, region, voivodeship]


def slug(value):
    decomposed = unicodedata.normalize("NFD", value.casefold()).replace("ł", "l")
    return re.sub(r"[^a-z0-9]+", "", decomposed)


def audit_enums(path, tables, nuts):
    source = path.read_text(encoding="utf-8")
    names = {
        "POLSKA": {"Polska": "Polska"},
        "WOJEWODZTWO": {code: name for code, name in tables["WOJEWODZTWO"].items()},
        "PODREGION": {code: name for code, name, *_ in nuts},
    }
    voivodeships = tables["WOJEWODZTWO"]
    counties = tables["POWIAT"] | tables["MIASTO_NA_PRAWACH_POWIATU"]
    for type_name, segment in (("POWIAT", "powiat"), ("MIASTO_NA_PRAWACH_POWIATU", "miasto")):
        names[type_name] = {
            code: f"{voivodeships[code[:2]]}|{segment}|{name}"
            for code, name in tables[type_name].items()
        }
    names["GMINA"] = {
        code: slug(" ".join((voivodeships[code[:2]], counties[code[:4]], name, MUNICIPALITY_KINDS[code[-1]])))
        for code, name in tables["GMINA"].items()
    }
    unresolved = []
    counts = {}
    for enum, type_name in ENUM_TYPES.items():
        pattern = rf"export enum {enum}\s*\{{([^}}]+)\}}"
        entries = re.findall(r'(\w+)\s*=\s*"([^"]+)"', re.search(pattern, source)[1])
        if not entries:
            raise ValueError(f"Missing legacy enum entries for {enum}.")
        by_name = {}
        for code, name in names[type_name].items():
            by_name.setdefault(name.casefold(), []).append(code)
        counts[type_name] = {"total": len(entries), "mapped": 0}
        for key, value in entries:
            if type_name == "GMINA":
                candidates = [value] if names[type_name].get(value) == slug(key) else []
            else:
                candidates = by_name.get(value.casefold(), [])
            if len(candidates) == 1:
                counts[type_name]["mapped"] += 1
            else:
                unresolved.append({"type": type_name, "key": key, "value": value, "candidates": candidates})
    return {"byType": counts, "unresolved": unresolved}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--terc", type=Path, required=True, help="Extracted GUS TERC Urzędowy CSV")
    parser.add_argument("--nuts2", type=Path, required=True, help="Eurostat GISCO NUTS 2024 level 2 labels GeoJSON")
    parser.add_argument("--nuts3", type=Path, required=True, help="Eurostat GISCO NUTS 2024 level 3 labels GeoJSON")
    parser.add_argument("--legacy", type=Path, help="Legacy geography.ts to audit against the official catalog")
    parser.add_argument("--report", type=Path, help="Write the catalog and legacy coverage report here")
    parser.add_argument("--output", type=Path, default=Path("src/shared/data/geography-catalog.json"))
    args = parser.parse_args()
    tables, date = read_terc(args.terc)
    regions = read_nuts(args.nuts2, 2)
    subregions = read_nuts(args.nuts3, 3)
    if len(regions) != 17 or len(subregions) != 73:
        raise ValueError("Expected all Polish NUTS 2024 regions and subregions.")
    nuts = list(nuts_subregions(regions, subregions, tables["WOJEWODZTWO"]))
    sources = {
        "terc": {"version": "TERC Urzędowy", "effectiveDate": date, "url": TERC_URL, "sha256": sha256(args.terc)},
        "nuts": {
            "version": "NUTS 2024", "effectiveDate": "2024-01-01", "url": NUTS_URL,
            "sha256Level2": sha256(args.nuts2), "sha256Level3": sha256(args.nuts3),
        },
    }
    report = {
        "sources": sources,
        "catalogCounts": {"POLSKA": 1, **{kind: len(rows) for kind, rows in tables.items()}, "PODREGION": len(nuts)},
    }
    if args.legacy:
        report["legacy"] = audit_enums(args.legacy, tables, nuts)
    report_json = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.report:
        args.report.write_text(report_json, encoding="utf-8")
    print(report_json, end="")
    if report.get("legacy", {}).get("unresolved"):
        return 1
    # Keep one unit per line so catalog version changes can be reviewed in Git.
    catalog = ",\n".join(
        f'    "{kind}": [\n'
        + ",\n".join(f"      {json.dumps(row, ensure_ascii=False)}" for row in rows)
        + "\n    ]"
        for kind, rows in [*((kind, sorted(rows.items())) for kind, rows in tables.items()), ("PODREGION", nuts)]
    )
    args.output.write_text(
        '{\n  "version": 1,\n  "sources": ' + json.dumps(sources, ensure_ascii=False)
        + ',\n  "units": {\n' + catalog + '\n  }\n}\n',
        encoding="utf-8",
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
