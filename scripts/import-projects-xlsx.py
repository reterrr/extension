#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import unicodedata
import urllib.error
import urllib.request
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse
from xml.etree import ElementTree as ET

NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships"

PROJECT_HEADERS = [
    "projekt_id",
    "nazwa_projektu",
    "typ_odbiorcy",
    "data_start",
    "data_koniec",
    "status_projektu",
    "link_do_harmonogramu",
    "link_do_dokumentow",
    "operator_id",
]
GEO_DICT_HEADERS = [
    "geo_id",
    "parent_geo_id",
    "poziom",
    "geo_typ",
    "nazwa",
    "canonical_geo_id",
]
GEO_PROJECT_HEADERS = ["geo_projekt_id", "projekt_id", "geo_id"]
GEOGRAPHY_CATALOG = Path(__file__).resolve().parents[1] / "src/shared/data/geography-catalog.json"
GEOGRAPHY_ROLES = {"include": "OBEJMUJE", "exclude": "WYKLUCZA"}

# Historical/legacy administrative names that appear in source workbooks but
# have a newer canonical name in Burbot's geography catalog.
POWIAT_NAME_ALIASES = {
    ("dolnośląskie", "jeleniogórski"): "karkonoski",
}

STATUS_MAP = {
    "aktywny": "AKTYWNY",
    "active": "AKTYWNY",
    "planowany": "PLANOWANY",
    "planned": "PLANOWANY",
    "zawieszony": "ZAWIESZONY",
    "suspended": "ZAWIESZONY",
    "zakończony": "ZAKONCZONY",
    "zakonczony": "ZAKONCZONY",
    "closed": "ZAKONCZONY",
}

DIACRITICS = str.maketrans(
    {
        "ą": "a",
        "ć": "c",
        "ę": "e",
        "ł": "l",
        "ń": "n",
        "ó": "o",
        "ś": "s",
        "ź": "z",
        "ż": "z",
        "Ą": "A",
        "Ć": "C",
        "Ę": "E",
        "Ł": "L",
        "Ń": "N",
        "Ó": "O",
        "Ś": "S",
        "Ź": "Z",
        "Ż": "Z",
    }
)


def col_index(cell_ref: str) -> int:
    letters = "".join(ch for ch in cell_ref if ch.isalpha()).upper()
    value = 0
    for ch in letters:
        value = value * 26 + (ord(ch) - 64)
    return value - 1


def read_shared_strings(zf: zipfile.ZipFile) -> list[str]:
    try:
        root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
    except KeyError:
        return []
    out: list[str] = []
    for si in root.findall(f"{{{NS_MAIN}}}si"):
        out.append("".join(t.text or "" for t in si.iter(f"{{{NS_MAIN}}}t")))
    return out


def workbook_sheet_paths(zf: zipfile.ZipFile) -> dict[str, str]:
    workbook = ET.fromstring(zf.read("xl/workbook.xml"))
    rels = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
    rel_targets = {
        rel.attrib["Id"]: rel.attrib["Target"]
        for rel in rels.findall(f"{{{NS_PKG_REL}}}Relationship")
    }
    result: dict[str, str] = {}
    for sheet in workbook.findall(f".//{{{NS_MAIN}}}sheet"):
        name = sheet.attrib.get("name", "")
        rel_id = sheet.attrib.get(f"{{{NS_REL}}}id", "")
        target = rel_targets.get(rel_id)
        if not target:
            continue
        result[name] = (
            target.lstrip("/")
            if target.startswith("/")
            else "xl/" + target.lstrip("./")
        )
    return result


def cell_value(cell: ET.Element, shared: list[str]) -> str:
    cell_type = cell.attrib.get("t")
    if cell_type == "inlineStr":
        return "".join(t.text or "" for t in cell.iter(f"{{{NS_MAIN}}}t"))
    value_node = cell.find(f"{{{NS_MAIN}}}v")
    raw = "" if value_node is None or value_node.text is None else value_node.text
    if cell_type == "s" and raw:
        index = int(raw)
        return shared[index] if 0 <= index < len(shared) else ""
    if cell_type == "b":
        return "TRUE" if raw == "1" else "FALSE"
    return raw


def read_sheet(zf: zipfile.ZipFile, sheet_path: str, shared: list[str]) -> list[list[str]]:
    root = ET.fromstring(zf.read(sheet_path))
    rows: list[list[str]] = []
    for row in root.findall(f".//{{{NS_MAIN}}}row"):
        values: dict[int, str] = {}
        for cell in row.findall(f"{{{NS_MAIN}}}c"):
            ref = cell.attrib.get("r", "A1")
            values[col_index(ref)] = cell_value(cell, shared).strip()
        if values:
            width = max(values) + 1
            rows.append([values.get(i, "") for i in range(width)])
    return rows


def rows_as_records(rows: list[list[str]], expected: list[str], label: str) -> list[dict[str, str]]:
    if not rows:
        raise ValueError(f"{label} sheet is empty.")
    headers = [str(value).strip() for value in rows[0]]
    missing = [header for header in expected if header not in headers]
    if missing:
        raise ValueError(f"{label} is missing columns: {', '.join(missing)}.")
    records: list[dict[str, str]] = []
    for raw in rows[1:]:
        row = raw + [""] * (len(headers) - len(raw))
        if not any(value.strip() for value in row):
            continue
        records.append({headers[i]: row[i].strip() for i in range(len(headers))})
    return records


def read_workbook(path: Path) -> tuple[list[dict[str, str]], list[dict[str, str]], list[dict[str, str]]]:
    with zipfile.ZipFile(path) as zf:
        shared = read_shared_strings(zf)
        sheet_paths = workbook_sheet_paths(zf)
        for required in ("Projekty", "Geografia_Slownik", "Geografia_Projekty"):
            if required not in sheet_paths:
                raise ValueError(f"Workbook is missing worksheet {required!r}.")
        projects = rows_as_records(
            read_sheet(zf, sheet_paths["Projekty"], shared),
            PROJECT_HEADERS,
            "Projekty",
        )
        geo_dict = rows_as_records(
            read_sheet(zf, sheet_paths["Geografia_Slownik"], shared),
            GEO_DICT_HEADERS,
            "Geografia_Slownik",
        )
        geo_projects = rows_as_records(
            read_sheet(zf, sheet_paths["Geografia_Projekty"], shared),
            GEO_PROJECT_HEADERS,
            "Geografia_Projekty",
        )
    return projects, geo_dict, geo_projects


def excel_date(value: str, field: str, project_id: str) -> str:
    try:
        serial = float(value)
    except ValueError as exc:
        raise ValueError(f"{project_id}.{field}: expected Excel date serial, got {value!r}.") from exc
    date = datetime(1899, 12, 30) + timedelta(days=serial)
    return date.date().isoformat()


def optional_date(value: str, field: str, project_id: str) -> str | None:
    value = value.strip()
    if not value:
        return None
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        try:
            return datetime.strptime(value, "%Y-%m-%d").date().isoformat()
        except ValueError as exc:
            raise ValueError(
                f"{project_id}.{field}: invalid calendar date {value!r}."
            ) from exc
    return excel_date(value, field, project_id)


def valid_url(value: str, label: str) -> str | None:
    value = value.strip()
    if not value:
        return None
    parsed = urlparse(value)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError(f"{label}: invalid HTTP(S) URL {value!r}.")
    return value


def best_source_url(project: dict[str, str]) -> str | None:
    candidates = [
        project.get("link_do_dokumentow", ""),
        project.get("Link do harmonogramu / naborów", ""),
        project.get("link_do_harmonogramu", ""),
    ]
    valid = [valid_url(value, project["projekt_id"]) for value in candidates if value.strip()]
    valid = [value for value in valid if value]
    html_like = [value for value in valid if not value.lower().split("?", 1)[0].endswith(".pdf")]
    return (html_like or valid or [None])[0]


def stable_url(project: dict[str, str]) -> str | None:
    for key in ("Link do harmonogramu / naborów", "link_do_harmonogramu"):
        value = project.get(key, "").strip()
        if value:
            return valid_url(value, f"{project['projekt_id']}.{key}")
    return None


def normalize_key(value: str) -> str:
    value = value.translate(DIACRITICS)
    value = unicodedata.normalize("NFKD", value)
    value = "".join(ch for ch in value if not unicodedata.combining(ch))
    value = re.sub(r"[^A-Za-z0-9]+", "_", value).strip("_")
    return value.upper()


def strip_city_prefix(value: str) -> str:
    text = value.strip()
    for prefix in ("m.st. ", "m. ", "miasto "):
        if text.casefold().startswith(prefix.casefold()):
            return text[len(prefix):].strip()
    return text


def strip_locality_prefix(value: str) -> str:
    text = value.strip()
    for prefix in ("gmina ", "m.st. ", "m. ", "miasto "):
        if text.casefold().startswith(prefix.casefold()):
            return text[len(prefix):].strip()
    return text


def canonical_powiat_name(wojewodztwo: str, powiat: str) -> str:
    woj = wojewodztwo.strip().casefold()
    name = strip_city_prefix(powiat).strip().casefold()
    return POWIAT_NAME_ALIASES.get((woj, name), name)


class GeographyCatalog:
    def __init__(self, source_path: Path):
        source = json.loads(source_path.read_text(encoding="utf-8"))
        if source.get("version") != 1:
            raise ValueError(f"Unknown geography catalog version: {source_path}.")
        self.units = {
            type_name: {code: (name, code[:2]) for code, name in records}
            for type_name, records in source["units"].items() if type_name != "PODREGION"
        }
        self.units["PODREGION"] = {
            code: (name, region_woj)
            for code, name, _region, region_woj in source["units"]["PODREGION"]
        }
        self.units["POLSKA"] = {"": ("Polska", "")}

    def resolve(self, type_name: str, name: str, label: str, *, code: str = "",
                woj: str = "", county_code: str = "", municipality_kind: str = "") -> dict[str, Any]:
        matches = [
            (identity, official_name)
            for identity, (official_name, woj_code) in self.units[type_name].items()
            if (not code or identity == code)
            and normalize_key(official_name) == normalize_key(name)
            and (not woj or normalize_key(self.units["WOJEWODZTWO"].get(woj_code, ("", ""))[0]) == normalize_key(woj))
            and (not county_code or identity.startswith(county_code))
            and (not municipality_kind or identity.endswith(municipality_kind))
        ]
        if len(matches) != 1:
            rendered = ", ".join(candidate for candidate, _ in matches) or "none"
            raise ValueError(
                f"{label}: could not uniquely resolve {type_name} {name!r} in {woj!r}; "
                f"code: {code or 'unspecified'}, candidates: {rendered}."
            )
        identity, official_name = matches[0]
        return {
            "type": type_name,
            "name": official_name,
            "terytCode": None if type_name in {"POLSKA", "PODREGION"} else identity,
            **({"nutsCode": identity} if type_name == "PODREGION" else {}),
        }


def ancestors(geo: dict[str, str], geo_by_id: dict[str, dict[str, str]]) -> list[dict[str, str]]:
    result: list[dict[str, str]] = []
    current = geo
    seen: set[str] = set()
    while current.get("parent_geo_id"):
        parent_id = current["parent_geo_id"]
        if parent_id in seen:
            raise ValueError(f"Geography cycle detected at {parent_id}.")
        seen.add(parent_id)
        parent = geo_by_id.get(parent_id)
        if not parent:
            raise ValueError(f"Unknown parent geography {parent_id} for {geo['geo_id']}.")
        result.append(parent)
        current = parent
    return result


def canonical_geography(
    geo: dict[str, str],
    geo_by_id: dict[str, dict[str, str]],
    catalog: GeographyCatalog,
) -> dict[str, Any]:
    lineage = [geo, *ancestors(geo, geo_by_id)]
    woj = next((row["nazwa"] for row in lineage if row["geo_typ"] == "wojewodztwo"), "")
    kind = geo["geo_typ"].strip().casefold()
    name = geo["nazwa"].strip()
    label = geo["geo_id"]
    teryt_code = geo.get("teryt_code", "")
    nuts_code = geo.get("nuts_code", "")
    city_marked = name.casefold().startswith(("m. ", "m.st. ", "miasto "))

    if (teryt_code and kind in {"polska", "podregion"}) or (nuts_code and kind != "podregion"):
        raise ValueError(f"{label}: identifier system disagrees with geography type.")
    if kind == "polska":
        return catalog.resolve("POLSKA", name, label)
    if kind == "wojewodztwo":
        return catalog.resolve("WOJEWODZTWO", name, label, code=teryt_code)
    if kind == "podregion":
        return catalog.resolve("PODREGION", name, label, code=nuts_code, woj=woj)
    if kind in {"powiat", "miasto"}:
        if not (woj or teryt_code):
            raise ValueError(f"{label}: county needs a TERC code or a voivodeship parent.")
        if kind == "miasto" or city_marked:
            return catalog.resolve("MIASTO_NA_PRAWACH_POWIATU", strip_city_prefix(name),
                                   label, code=teryt_code, woj=woj)
        return catalog.resolve("POWIAT", canonical_powiat_name(woj, name),
                               label, code=teryt_code, woj=woj)
    if kind == "gmina":
        county = next((row for row in lineage[1:] if row["geo_typ"] in {"powiat", "miasto"}), None)
        county_code = ""
        if county:
            county_code = canonical_geography(county, geo_by_id, catalog)["terytCode"]
        if not (county_code or teryt_code):
            raise ValueError(f"{label}: municipality needs a TERC code or a county parent.")
        return catalog.resolve(
            "GMINA", strip_locality_prefix(name), label, code=teryt_code, woj=woj,
            county_code=county_code, municipality_kind="1" if city_marked else "",
        )
    raise ValueError(f"{label}: unsupported geography type {kind!r}.")


def geography_identity(row: dict[str, Any]) -> tuple[str, str | None]:
    return row["type"], row["terytCode"] or row.get("nutsCode")


def geography_role(row: dict[str, str]) -> str:
    role = row.get("typ", "").casefold() or "include"
    if role not in GEOGRAPHY_ROLES:
        raise ValueError(f"Unsupported geography role {role!r}.")
    return GEOGRAPHY_ROLES[role]


def empty_state() -> dict[str, Any]:
    return {
        "version": 1,
        "revision": 0,
        "objects": [],
        "rules": [],
        "geographies": [],
        "operatorAssignments": [],
        "operatorContacts": [],
        "fileSources": [],
        "importSources": [],
        "financingRules": [],
        "documentRequirements": [],
    }


def get_state(base_url: str) -> dict[str, Any]:
    try:
        with urllib.request.urlopen(base_url.rstrip("/") + "/state") as response:
            if response.status == 204:
                return empty_state()
            state = json.load(response)
    except urllib.error.HTTPError as exc:
        if exc.code == 204:
            return empty_state()
        raise RuntimeError(f"DB service GET /state failed: HTTP {exc.code}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(
            f"Cannot reach Burbot DB service at {base_url}. Start it with `npm run db`."
        ) from exc
    if (
        state.get("version") != 1
        or not isinstance(state.get("objects"), list)
        or not isinstance(state.get("geographies", []), list)
    ):
        raise RuntimeError("DB service returned an unsupported workspace state.")
    return state


def put_state(base_url: str, state: dict[str, Any]) -> None:
    payload = json.dumps(state, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        base_url.rstrip("/") + "/state",
        data=payload,
        method="PUT",
        headers={"Content-Type": "application/json", "If-Match": f'"{state["revision"] - 1}"'},
    )
    try:
        with urllib.request.urlopen(request) as response:
            if response.status != 200:
                raise RuntimeError(f"DB service PUT /state failed: HTTP {response.status}")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"DB service PUT /state failed: HTTP {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Cannot reach Burbot DB service at {base_url}.") from exc


def find_by_stable_key(
    objects: list[dict[str, Any]],
    object_type: str,
    stable_key: str,
) -> dict[str, Any] | None:
    for obj in objects:
        if obj.get("type") == object_type and obj.get("id") == stable_key:
            return obj
    for obj in objects:
        if obj.get("type") == object_type and obj.get("importKey") == stable_key:
            return obj
    return None


def resolve_operator(objects: list[dict[str, Any]], operator_key: str) -> str:
    operator = find_by_stable_key(objects, "operator", operator_key)
    if not operator:
        raise ValueError(
            f"Project references missing operator {operator_key}. Import operators first."
        )
    return str(operator["id"])


def validate_input(
    projects: list[dict[str, str]],
    geo_dict: list[dict[str, str]],
    geo_projects: list[dict[str, str]],
    catalog: GeographyCatalog,
) -> dict[str, dict[str, Any]]:
    project_ids = [row["projekt_id"] for row in projects]
    if any(not value for value in project_ids):
        raise ValueError("Every project must have projekt_id.")
    if len(project_ids) != len(set(project_ids)):
        raise ValueError("Duplicate projekt_id in Projekty sheet.")

    geo_by_id = {row["geo_id"]: row for row in geo_dict}
    if len(geo_by_id) != len(geo_dict):
        raise ValueError("Duplicate geo_id in Geografia_Slownik.")

    link_ids = [row["geo_projekt_id"] for row in geo_projects]
    if len(link_ids) != len(set(link_ids)):
        raise ValueError("Duplicate geo_projekt_id in Geografia_Projekty.")

    project_set = set(project_ids)
    project_main_operator = {
        row["projekt_id"]: row["operator_id"]
        for row in projects
    }
    linked_projects: set[str] = set()
    used_geo_ids: set[str] = set()
    pairs = set()
    for row in geo_projects:
        project_id = row["projekt_id"]
        geo_id = row["geo_id"]
        if project_id not in project_set:
            raise ValueError(f"Unknown project in geography link: {project_id}.")
        if geo_id not in geo_by_id:
            raise ValueError(f"Unknown geo_id in geography link: {geo_id}.")
        operator_id = (
            row.get("operator_id", "").strip()
            or project_main_operator.get(project_id, "")
        )
        pair = (project_id, operator_id, geo_id, geography_role(row))
        if pair in pairs:
            raise ValueError(
                "Duplicate project/operator/geography assignment: "
                f"{project_id} / {operator_id} -> {geo_id}."
            )
        pairs.add(pair)
        linked_projects.add(project_id)
        used_geo_ids.add(geo_id)

    missing = sorted(project_set - linked_projects)
    if missing:
        raise ValueError(
            f"{len(missing)} project(s) have no geography: {', '.join(missing[:10])}."
        )

    canonical = {
        geo_id: canonical_geography(geo_by_id[geo_id], geo_by_id, catalog)
        for geo_id in used_geo_ids
    }
    canonical_pairs = {(project, operator, geography_identity(canonical[geo_id]), role)
                       for project, operator, geo_id, role in pairs}
    if len(canonical_pairs) != len(pairs):
        raise ValueError("Multiple Workbook geography rows refer to the same official project/operator/role condition.")
    return canonical


def merge_projects(
    state: dict[str, Any],
    projects: list[dict[str, str]],
    geo_projects: list[dict[str, str]],
    canonical_geo: dict[str, dict[str, Any]],
    source_name: str,
) -> dict[str, int]:
    objects = state.setdefault("objects", [])
    geographies = state.setdefault("geographies", [])
    operator_assignments = state.setdefault("operatorAssignments", [])
    now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    project_objects: dict[str, dict[str, Any]] = {}
    created = 0
    updated = 0

    # Resolve every operator before mutating anything so the import is all-or-nothing
    # at the application layer.
    operator_ids = {
        row["projekt_id"]: resolve_operator(objects, row["operator_id"])
        for row in projects
    }
    geography_operator_ids = {
        row["geo_projekt_id"]: (
            resolve_operator(objects, row.get("operator_id", ""))
            if row.get("operator_id", "").strip()
            else operator_ids[row["projekt_id"]]
        )
        for row in geo_projects
    }

    for row in projects:
        project_key = row["projekt_id"]
        project = find_by_stable_key(objects, "project", project_key)
        if project is None:
            project = {
                "id": project_key,
                "type": "project",
                "label": row["nazwa_projektu"],
                "values": {},
                "createdAt": now,
                "creationNote": f"Imported from {source_name}",
            }
            objects.append(project)
            created += 1
        else:
            updated += 1

        type_value = row["typ_odbiorcy"].upper()
        if type_value not in {"B2B", "B2C"}:
            raise ValueError(f"{project_key}.typ_odbiorcy: unsupported value {type_value!r}.")

        status_key = row["status_projektu"].strip().casefold()
        if status_key not in STATUS_MAP:
            raise ValueError(
                f"{project_key}.status_projektu: unsupported value {row['status_projektu']!r}."
            )

        values = project.setdefault("values", {})
        values["name"] = row["nazwa_projektu"]
        values.pop("operator_id", None)
        operator_id = operator_ids[project_key]
        for assignment in operator_assignments:
            if (
                str(assignment.get("objectId", "")) == str(project["id"])
                and assignment.get("operatorType") == "GLOWNY"
                and str(assignment.get("operatorId", "")) != operator_id
            ):
                assignment["operatorType"] = "DODATKOWY"
        assignment = next(
            (
                item
                for item in operator_assignments
                if str(item.get("objectId", "")) == str(project["id"])
                and str(item.get("operatorId", "")) == operator_id
            ),
            None,
        )
        if assignment is None:
            operator_assignments.append(
                {
                    "id": f"xlsx:{project_key}:operator:{operator_id}",
                    "objectId": str(project["id"]),
                    "operatorId": operator_id,
                    "operatorType": "GLOWNY",
                }
            )
        else:
            assignment["operatorType"] = "GLOWNY"

        values["type"] = type_value
        values["status"] = STATUS_MAP[status_key]
        values["start_date"] = excel_date(row["data_start"], "data_start", project_key)
        values["end_date"] = excel_date(row["data_koniec"], "data_koniec", project_key)

        schedule_url = stable_url(row)
        if schedule_url:
            values["announcements_site_url"] = schedule_url
        else:
            values.pop("announcements_site_url", None)

        project_url = (
            valid_url(
                row.get("strona_projektu", ""),
                f"{project_key}.strona_projektu",
            )
            if row.get("strona_projektu", "").strip()
            else None
        )
        if project_url:
            values["project_url"] = project_url
        else:
            values.pop("project_url", None)

        documents_url = valid_url(
            row.get("link_do_dokumentow", ""),
            f"{project_key}.link_do_dokumentow",
        ) if row.get("link_do_dokumentow", "").strip() else None
        if documents_url:
            values["documents_url"] = documents_url
        else:
            values.pop("documents_url", None)

        direct_documents = row.get("link_prowadzi_do_dokumentow", "").strip().casefold()
        if direct_documents:
            if direct_documents not in {"tak", "nie", "true", "false", "1", "0"}:
                raise ValueError(
                    f"{project_key}.link_prowadzi_do_dokumentow: expected tak/nie."
                )
            values["documents_link_direct"] = direct_documents in {"tak", "true", "1"}
        else:
            values.pop("documents_link_direct", None)

        for field, column in (
            ("notes", "uwagi"),
            ("schedule_note", "Uwaga"),
            ("technical_notes", "uwagi_techniczne"),
            ("funding_rules", "zasady_dofinansowania"),
            ("funding_verification_url", "zrodlo_weryfikacji_finansow"),
        ):
            value = row.get(column, "").strip()
            if value:
                values[field] = value
            else:
                values.pop(field, None)

        funding_verified_at = optional_date(
            row.get("data_weryfikacji_finansow", ""),
            "data_weryfikacji_finansow",
            project_key,
        )
        if funding_verified_at:
            values["funding_verified_at"] = funding_verified_at
        else:
            values.pop("funding_verified_at", None)

        values["last_checked_at"] = now

        project["type"] = "project"
        project["label"] = row["nazwa_projektu"]
        project["importKey"] = project_key
        project["updatedAt"] = now
        source_url = best_source_url(row)
        if source_url:
            project["sourceUrl"] = source_url
        else:
            project.pop("sourceUrl", None)

        if row.get("uwagi") and not project.get("creationNote"):
            project["creationNote"] = f"Imported from {source_name}. {row['uwagi']}"

        project_objects[project_key] = project

    imported_object_ids = {str(project["id"]) for project in project_objects.values()}
    preserved = [
        row
        for row in geographies
        if str(row.get("objectId", "")) not in imported_object_ids
    ]
    imported_geographies: list[dict[str, Any]] = []

    for row in geo_projects:
        project = project_objects[row["projekt_id"]]
        geography_operator_id = geography_operator_ids[row["geo_projekt_id"]]
        project_main_operator_id = operator_ids[row["projekt_id"]]

        assignment = next(
            (
                item
                for item in operator_assignments
                if str(item.get("objectId", "")) == str(project["id"])
                and str(item.get("operatorId", "")) == geography_operator_id
            ),
            None,
        )
        if assignment is None:
            operator_assignments.append(
                {
                    "id": f"xlsx:{row['projekt_id']}:operator:{geography_operator_id}",
                    "objectId": str(project["id"]),
                    "operatorId": geography_operator_id,
                    "operatorType": (
                        "GLOWNY"
                        if geography_operator_id == project_main_operator_id
                        else "DODATKOWY"
                    ),
                }
            )

        imported_geographies.append(
            {
                "id": row["geo_projekt_id"],
                "objectId": str(project["id"]),
                "operatorId": geography_operator_id,
                **canonical_geo[row["geo_id"]],
                "role": geography_role(row),
            }
        )

    state["geographies"] = preserved + imported_geographies
    state["revision"] = int(state.get("revision", 0)) + 1

    return {
        "total_projects": len(projects),
        "created": created,
        "updated": updated,
        "geography_rows": len(imported_geographies),
        "revision": state["revision"],
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Import BUR projects and their geography from XLSX into Burbot SQLite."
    )
    parser.add_argument("xlsx", type=Path, help="Path to bur_.xlsx")
    parser.add_argument(
        "--db-url",
        default=os.environ.get("BURBOT_DB_URL", "http://127.0.0.1:8765"),
    )
    parser.add_argument(
        "--geography-source",
        type=Path,
        default=GEOGRAPHY_CATALOG,
        help="Path to the generated TERC and NUTS geography catalog.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate XLSX and geography mapping only; do not modify SQLite.",
    )
    args = parser.parse_args()

    if not args.xlsx.is_file():
        raise SystemExit(f"File does not exist: {args.xlsx}")

    projects, geo_dict, geo_projects = read_workbook(args.xlsx)
    catalog = GeographyCatalog(args.geography_source)
    canonical_geo = validate_input(projects, geo_dict, geo_projects, catalog)

    geography_type_counts: dict[str, int] = {}
    for entry in canonical_geo.values():
        geo_type = entry["type"]
        geography_type_counts[geo_type] = geography_type_counts.get(geo_type, 0) + 1

    print(f"Validated {len(projects)} projects from {args.xlsx.name}.")
    print(f"Validated {len(geo_projects)} project/geography assignments.")
    print(
        "Canonical geography objects used: "
        + ", ".join(
            f"{key}={value}" for key, value in sorted(geography_type_counts.items())
        )
        + "."
    )

    if args.dry_run:
        print("Dry run complete; database was not modified.")
        return 0

    state = get_state(args.db_url)
    summary = merge_projects(
        state,
        projects,
        geo_projects,
        canonical_geo,
        args.xlsx.name,
    )
    put_state(args.db_url, state)

    print(
        "Imported {total_projects} projects: {created} created, {updated} updated; "
        "{geography_rows} geography rows; workspace revision {revision}.".format(
            **summary
        )
    )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, RuntimeError, zipfile.BadZipFile) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1)
