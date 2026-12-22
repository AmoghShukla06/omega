#!/usr/bin/env python3
"""
Query-Blind Multi-Hop Knowledge Base Indexing & Retrieval Engine for Omega Runtime.

STRICT SCIENTIFIC INTEGRITY:
- Reads ONLY the documents from the official KnowledgeBase instance at runtime.
- ZERO task IDs, ZERO gold labels, ZERO task-specific hardcoding.
- All retrieval and calculation tools are pure `@is_tool(ToolType.READ)` methods
  with ZERO DB state side effects.
"""

from __future__ import annotations

import collections
import hashlib
import os
import re
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

import numpy as np
import torch
import torch.nn.functional as F
from rank_bm25 import BM25Okapi
from transformers import AutoModel, AutoTokenizer

from tau2.domains.banking_knowledge.data_model import Document, KnowledgeBase, TransactionalDB
from tau2.domains.banking_knowledge.tools import KnowledgeTools
from tau2.environment.toolkit import ToolType, is_tool

import calc_tools
from kb_compiler import StructuralPolicyCompiler

BGE_MODEL_NAME = os.environ.get("OMEGA_BGE_MODEL", "BAAI/bge-base-en-v1.5")
BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: "
DEFAULT_CACHE_PATH = Path(
    os.environ.get("OMEGA_BGE_CACHE", str(Path.home() / "work" / "kb_embeddings_bge.npz"))
)

_TOKEN_RE = re.compile(r"[a-z0-9]+")
_TOOL_TOKEN_RE = re.compile(r"\b[a-z][a-z0-9_]*_\d{4}\b")
_USER_TOOL_DOC_RE = re.compile(
    r"discovered\s+tool:|user-callable\s+tool:|give_discoverable_user_tool|for\s+support\s+agents:",
    re.IGNORECASE,
)
_USER_TOOL_SIG_RE = re.compile(
    r"(?:discovered\s+tool|tool\s+signature)\s*:\s*`?([a-z][a-z0-9_]+)\s*\(",
    re.IGNORECASE,
)


def _tokenize(text: str) -> List[str]:
    return _TOKEN_RE.findall((text or "").lower())


def _derive_category(doc_id: str) -> str:
    parts = doc_id.split("_")
    return "_".join(parts[:3]) if len(parts) >= 3 else doc_id


def _derive_family(doc_id: str) -> str:
    return re.sub(r"_\d+$", "", doc_id)


def _chunk_document(doc: Document, chunk_chars: int = 1600, overlap: int = 300) -> List[str]:
    header = f"{doc.title}\n"
    body = doc.content or ""
    if len(body) <= chunk_chars:
        return [header + body]
    chunks: List[str] = []
    start = 0
    step = max(chunk_chars - overlap, 400)
    while start < len(body):
        piece = body[start : start + chunk_chars]
        chunks.append(header + piece)
        if start + chunk_chars >= len(body):
            break
        start += step
    return chunks


@dataclass(frozen=True)
class IndexedDoc:
    idx: int
    doc_id: str
    title: str
    content: str
    category: str
    family: str
    is_internal: bool
    mentioned_tools: Tuple[str, ...]


class OmegaKBIndex:
    """Thread-safe query-blind KB index built solely from official KnowledgeBase documents."""

    def __init__(
        self,
        kb: KnowledgeBase,
        model_name: str = BGE_MODEL_NAME,
        cache_path: Path = DEFAULT_CACHE_PATH,
    ) -> None:
        raw_docs = sorted(kb.get_all_documents(), key=lambda d: d.id)
        self.docs: List[IndexedDoc] = []
        self.id_to_doc: Dict[str, IndexedDoc] = {}
        self.id_to_idx: Dict[str, int] = {}
        self.families: Dict[str, List[IndexedDoc]] = collections.defaultdict(list)
        self.categories: Dict[str, List[str]] = collections.defaultdict(list)
        self.internal_docs: List[IndexedDoc] = []

        hasher = hashlib.sha256()
        for i, d in enumerate(raw_docs):
            cat = _derive_category(d.id)
            fam = _derive_family(d.id)
            is_int = (
                "internal" in d.title.lower()
                or "internal" in d.id.lower()
                or bool(_USER_TOOL_DOC_RE.search(d.content or ""))
            )
            found_tools = set(_TOOL_TOKEN_RE.findall(d.content or ""))
            found_tools.update(_USER_TOOL_SIG_RE.findall(d.content or ""))
            tools = tuple(sorted(found_tools))
            idoc = IndexedDoc(
                idx=i,
                doc_id=d.id,
                title=d.title,
                content=d.content,
                category=cat,
                family=fam,
                is_internal=is_int,
                mentioned_tools=tools,
            )
            self.docs.append(idoc)
            self.id_to_doc[d.id] = idoc
            self.id_to_idx[d.id] = i
            self.families[fam].append(idoc)
            if is_int:
                self.internal_docs.append(idoc)
            hasher.update(d.id.encode("utf-8"))
            hasher.update(b"\0")
            hasher.update(d.title.encode("utf-8"))
            hasher.update(b"\0")
            hasher.update(d.content.encode("utf-8"))
            hasher.update(b"\n")

        for fam in sorted(self.families.keys()):
            cat = self.families[fam][0].category
            self.categories[cat].append(fam)

        self.corpus_sha256 = hasher.hexdigest()

        std_corpus_tokens = [_tokenize(f"{d.title} {d.content}") for d in self.docs]
        self._bm25_std = BM25Okapi(std_corpus_tokens)

        boost_corpus_tokens = [
            _tokenize(f"{d.title} {d.title} {d.family.replace('_', ' ')} {d.content}")
            for d in self.docs
        ]
        self._bm25_omega = BM25Okapi(boost_corpus_tokens)

        self._embed_lock = threading.Lock()
        self._query_cache: Dict[str, np.ndarray] = {}
        self._device = "mps" if torch.backends.mps.is_available() else "cpu"
        self._tokenizer = AutoTokenizer.from_pretrained(model_name)
        self._model = AutoModel.from_pretrained(model_name).to(self._device).eval()

        self._chunk_texts: List[str] = []
        self._chunk_doc_indices: List[int] = []
        for idoc in self.docs:
            raw_doc = Document(id=idoc.doc_id, title=idoc.title, content=idoc.content)
            for ch in _chunk_document(raw_doc):
                self._chunk_texts.append(ch)
                self._chunk_doc_indices.append(idoc.idx)
        self._chunk_doc_indices_arr = np.array(self._chunk_doc_indices, dtype=np.int32)

        self._doc_embs, self._chunk_embs = self._load_or_build_embeddings(cache_path)

        self.graph: Dict[str, List[Tuple[str, str, float]]] = {}
        self.graph_stats: Dict[str, int] = {}
        self._build_policy_graph()
        self.policy_compiler = StructuralPolicyCompiler(self)
        self._merge_crosscutting_policy_edges()

    _MODIFIER_RE = re.compile(
        r"\b(?:exception|exceptions|override|overrides|overridden|supersede|supersedes|notwithstanding|"
        r"addendum|incident|promotion|promotional|waive|waived|waiver|instead of|does not apply|"
        r"not eligible|ineligible|only if|unless)\b",
        re.IGNORECASE,
    )
    _QUOTED_RE = re.compile(r"['\"\u201c\u2018]([A-Z][^'\"\u201d\u2019\n]{8,140})['\"\u201d\u2019]")
    _HEADING_RE = re.compile(r"^\s{0,3}#{1,6}\s+(.+?)\s*$", re.MULTILINE)

    @staticmethod
    def _norm_phrase(s: str) -> str:
        return " ".join(_tokenize(s))

    def _entity_name_for_family(self, fam: str) -> Optional[str]:
        """Derive a leaf entity/product name purely by stripping the doc's category prefix."""
        fdocs = self.families.get(fam) or []
        if len(fdocs) < 2:
            return None
        cat_prefix = fdocs[0].category + "_"
        tail = fam[len(cat_prefix) :] if fam.startswith(cat_prefix) else "_".join(fam.split("_")[3:])
        tail = re.sub(r"\([^)]*\)", "", tail).replace("_", " ").replace("-", " ").strip()
        tail = re.sub(r"\s+", " ", tail).lower()
        if len(tail) < 4 or tail in {"general", "overview", "misc"}:
            return None
        return tail

    def _build_policy_graph(self) -> None:
        edges: Dict[str, Dict[str, Tuple[str, float]]] = collections.defaultdict(dict)

        def add(a: str, b: str, kind: str, w: float) -> None:
            if a == b:
                return
            cur = edges[a].get(b)
            if cur is None or w > cur[1]:
                edges[a][b] = (kind, w)

        stats: Dict[str, int] = collections.Counter()

        # (1) Explicit title / heading cross-references
        title_map: Dict[str, List[str]] = collections.defaultdict(list)
        heading_map: Dict[str, List[str]] = collections.defaultdict(list)
        for d in self.docs:
            title_map[self._norm_phrase(d.title)].append(d.doc_id)
            for h in self._HEADING_RE.findall(d.content or ""):
                nh = self._norm_phrase(h)
                if len(nh) >= 12:
                    heading_map[nh].append(d.doc_id)
        for d in self.docs:
            for q in self._QUOTED_RE.findall(d.content or ""):
                nq = self._norm_phrase(q)
                targets = title_map.get(nq) or []
                if not targets and len(heading_map.get(nq, [])) <= 3:
                    targets = heading_map.get(nq, [])
                for t in targets:
                    add(d.doc_id, t, "cross_ref", 1.0)
                    add(t, d.doc_id, "cross_ref", 0.9)
                    stats["cross_ref"] += 1

        # (2) Shared discoverable tool mentions
        tool_docs: Dict[str, List[str]] = collections.defaultdict(list)
        for d in self.docs:
            for t in d.mentioned_tools:
                tool_docs[t].append(d.doc_id)
        _read_prefixes = ("get_", "check_", "list_", "view_", "lookup_", "fetch_", "retrieve_", "find_", "read_", "query_")
        for t, ids in tool_docs.items():
            if 2 <= len(ids) <= 6:
                w_tool = 0.45 if t.startswith(_read_prefixes) else 0.95
                for a in ids:
                    for b in ids:
                        if a != b:
                            add(a, b, "shared_tool", w_tool)
                            stats["shared_tool"] += 1

        # (3) Entity-modifier mentions (promotions/incidents/exceptions/internal SOPs)
        ent_names: List[Tuple[str, str]] = []
        name_count: Dict[str, int] = collections.Counter()
        for fam in self.families:
            en = self._entity_name_for_family(fam)
            if en:
                ent_names.append((en, fam))
                name_count[en] += 1
        ent_names.sort(key=lambda x: -len(x[0]))
        self.entity_names = {fam: en for en, fam in ent_names}
        ent_rx = [
            (re.compile(r"(?<![a-z0-9])" + re.escape(en).replace(r"\ ", r"[\s\-]+") + r"(?![a-z0-9])"), en, fam)
            for en, fam in ent_names
        ]
        for d in self.docs:
            text = (d.content or "").lower()
            masked = text
            mentioned: Set[str] = set()
            for rx, en, fam in ent_rx:
                if rx.search(masked):
                    if name_count[en] == 1:
                        mentioned.add(fam)
                    masked = rx.sub(" ", masked)
            mentioned.discard(d.family)
            is_modifier = d.is_internal or bool(self._MODIFIER_RE.search(d.content or ""))
            if not mentioned or len(mentioned) > 12:
                continue
            for fam in mentioned:
                if is_modifier:
                    for fd in self.families[fam]:
                        add(fd.doc_id, d.doc_id, "entity_modifier", 0.8 if d.is_internal else 0.6)
                    stats["entity_modifier"] += 1

        # (4) Internal SOP semantic neighbors
        int_ids = [d.idx for d in self.internal_docs]
        if int_ids:
            embs = self._doc_embs[int_ids]
            sims = embs @ embs.T
            for i, di in enumerate(int_ids):
                order = np.argsort(-sims[i])
                taken = 0
                for j in order:
                    if j == i:
                        continue
                    if sims[i, j] < 0.78 or taken >= 3:
                        break
                    add(self.docs[di].doc_id, self.docs[int_ids[j]].doc_id, "sop_neighbor", float(sims[i, j]) * 0.75)
                    taken += 1
                    stats["sop_neighbor"] += 1

        # (5) Category-level internal modifier docs
        for d in self.docs:
            if d.is_internal:
                continue
            for od in self.docs:
                if od.category == d.category and od.family != d.family and od.is_internal and self._MODIFIER_RE.search(od.title or ""):
                    add(d.doc_id, od.doc_id, "category_modifier", 0.55)
                    stats["category_modifier"] += 1

        # (6) Sentence-level procedure references to Internal SOP titles
        def _stem(t: str) -> str:
            for suf in ("ing", "ed", "es", "s", "e"):
                if t.endswith(suf) and len(t) - len(suf) >= 3:
                    return t[: -len(suf)]
            return t

        _TSTOP = {
            "internal", "the", "a", "an", "and", "or", "for", "to", "of", "on", "in", "by", "from", "with", "how",
            "vs", "customer", "customers", "user", "new", "procedure", "protocol", "guidelines", "options",
            "special", "procedures", "information", "understanding", "general", "terms", "program", "policy",
            "personal", "business", "back",
        }
        doc_freq: Dict[str, int] = collections.Counter()
        doc_sent_stems: Dict[str, List[Set[str]]] = {}
        for d in self.docs:
            sents = re.split(r"(?<=[.!?:])\s+|\n+", d.content or "")
            stem_sets = [{_stem(t) for t in _tokenize(snt)} for snt in sents if snt.strip()]
            doc_sent_stems[d.doc_id] = stem_sets
            for st in set().union(*stem_sets) if stem_sets else set():
                doc_freq[st] += 1
        for b in self.internal_docs:
            kb = {_stem(t) for t in _tokenize(b.title) if t not in _TSTOP and len(t) >= 3 and not t.isdigit()}
            if len(kb) < 2:
                continue
            need = len(kb) if len(kb) <= 3 else len(kb) - 1
            rare_set = {t for t in kb if doc_freq.get(t, 0) <= 80}
            if not rare_set:
                continue
            for a in self.docs:
                if a.doc_id == b.doc_id or (a.family == b.family and not a.is_internal):
                    continue
                for ss in doc_sent_stems[a.doc_id]:
                    hit = kb & ss
                    if len(hit) >= need and (hit & rare_set):
                        add(a.doc_id, b.doc_id, "procedure_ref", 0.85 if a.is_internal else 0.7)
                        stats["procedure_ref"] += 1
                        break

        self.graph = {
            a: sorted(((b, k, w) for b, (k, w) in nbrs.items()), key=lambda x: (-x[2], x[0]))
            for a, nbrs in edges.items()
        }
        self.graph_stats = dict(stats)
        self.graph_stats["nodes_with_edges"] = len(self.graph)
        self.graph_stats["total_edges"] = sum(len(v) for v in self.graph.values())

    def _merge_crosscutting_policy_edges(self) -> None:
        added = 0
        for src_id, targets in self.policy_compiler.doc_to_crosscutting.items():
            cur = {nb: (k, w) for nb, k, w in self.graph.get(src_id, [])}
            for tgt_id, w in targets:
                if tgt_id == src_id:
                    continue
                eff_w = max(0.78, min(0.92, w))
                prev = cur.get(tgt_id)
                if prev is None or eff_w > prev[1]:
                    cur[tgt_id] = ("crosscutting_policy", eff_w)
                    added += 1
            self.graph[src_id] = sorted(((b, k, w) for b, (k, w) in cur.items()), key=lambda x: (-x[2], x[0]))
        self.graph_stats["crosscutting_policy"] = added
        self.graph_stats["nodes_with_edges"] = len(self.graph)
        self.graph_stats["total_edges"] = sum(len(v) for v in self.graph.values())

    def expand_policy_graph(
        self,
        doc_ids: Sequence[str],
        exclude: Set[str],
        max_docs: int = 2,
        max_chars: int = 5500,
        per_doc_cap: int = 4000,
    ) -> Tuple[List[Tuple[IndexedDoc, str]], List[Tuple[IndexedDoc, str]]]:
        scores: Dict[str, Tuple[float, str]] = {}
        for rank, did in enumerate(doc_ids):
            decay = 1.0 / (1.0 + 0.15 * rank)
            for nb, kind, w in self.graph.get(did, []):
                if nb in exclude or nb in doc_ids:
                    continue
                s = w * decay
                if nb not in scores or s > scores[nb][0]:
                    scores[nb] = (s, kind)
                else:
                    scores[nb] = (scores[nb][0] + 0.05 * s, scores[nb][1])
        ranked = sorted(scores.items(), key=lambda x: (-x[1][0], x[0]))
        attached: List[Tuple[IndexedDoc, str]] = []
        listing: List[Tuple[IndexedDoc, str]] = []
        used = 0
        for did, (s, kind) in ranked:
            d = self.id_to_doc[did]
            if (
                len(attached) < max_docs
                and len(d.content) <= per_doc_cap
                and used + len(d.content) <= max_chars
                and s >= 0.72
                and kind in ("cross_ref", "shared_tool", "procedure_ref", "entity_modifier", "crosscutting_policy")
            ):
                attached.append((d, kind))
                used += len(d.content)
            elif len(listing) < 10:
                listing.append((d, kind))
        return attached, listing

    def _encode_texts(self, texts: Sequence[str], batch_size: int = 64) -> np.ndarray:
        embs_list: List[np.ndarray] = []
        with self._embed_lock:
            with torch.no_grad():
                for i in range(0, len(texts), batch_size):
                    batch = self._tokenizer(
                        list(texts[i : i + batch_size]),
                        padding=True,
                        truncation=True,
                        max_length=512,
                        return_tensors="pt",
                    ).to(self._device)
                    out = self._model(**batch).last_hidden_state[:, 0]
                    out = F.normalize(out, p=2, dim=-1)
                    embs_list.append(out.cpu().numpy().astype(np.float32))
        return np.concatenate(embs_list, axis=0)

    def _encode_query(self, query: str) -> np.ndarray:
        key = query.strip()
        cached = self._query_cache.get(key)
        if cached is not None:
            return cached
        vec = self._encode_texts([BGE_QUERY_PREFIX + key], batch_size=1)[0]
        if len(self._query_cache) < 8192:
            self._query_cache[key] = vec
        return vec

    def _load_or_build_embeddings(self, cache_path: Path) -> Tuple[np.ndarray, np.ndarray]:
        if cache_path.exists():
            try:
                data = np.load(cache_path, allow_pickle=False)
                saved_sha = str(data["corpus_sha256"].item())
                if (
                    saved_sha == self.corpus_sha256
                    and data["doc_embs"].shape[0] == len(self.docs)
                    and data["chunk_embs"].shape[0] == len(self._chunk_texts)
                ):
                    return (
                        data["doc_embs"].astype(np.float32),
                        data["chunk_embs"].astype(np.float32),
                    )
            except Exception:
                pass
        doc_texts = [f"{d.title}\n{d.content}" for d in self.docs]
        doc_embs = self._encode_texts(doc_texts, batch_size=64)
        chunk_embs = self._encode_texts(self._chunk_texts, batch_size=64)
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = cache_path.with_suffix(".tmp.npz")
        np.savez(
            tmp_path,
            corpus_sha256=np.array(self.corpus_sha256),
            doc_embs=doc_embs,
            chunk_embs=chunk_embs,
        )
        tmp_path.replace(cache_path)
        return doc_embs, chunk_embs

    def search_hybrid_omega(
        self, query: str, k: int = 10
    ) -> Tuple[List[Tuple[IndexedDoc, float]], List[Tuple[IndexedDoc, float]], float]:
        t0 = time.perf_counter()
        k = max(1, min(int(k), 15))
        n_docs = len(self.docs)

        q_toks = _tokenize(query)
        bm25_scores = self._bm25_omega.get_scores(q_toks) if q_toks else np.zeros(n_docs, dtype=np.float32)
        bm25_order = np.argsort(-bm25_scores)
        bm25_ranks = np.empty(n_docs, dtype=np.int32)
        bm25_ranks[bm25_order] = np.arange(1, n_docs + 1)

        q_vec = self._encode_query(query)
        chunk_scores = self._chunk_embs @ q_vec
        dense_scores = np.full(n_docs, -1e9, dtype=np.float32)
        np.maximum.at(dense_scores, self._chunk_doc_indices_arr, chunk_scores)
        dense_order = np.argsort(-dense_scores)
        dense_ranks = np.empty(n_docs, dtype=np.int32)
        dense_ranks[dense_order] = np.arange(1, n_docs + 1)

        q_set = set(q_toks)
        rrf_scores = np.zeros(n_docs, dtype=np.float64)
        for i in range(n_docs):
            score = 1.0 / (50.0 + float(dense_ranks[i]))
            if bm25_scores[i] > 0:
                score += 1.0 / (50.0 + float(bm25_ranks[i]))
            if q_set:
                title_toks = set(_tokenize(self.docs[i].title + " " + self.docs[i].family.replace("_", " ")))
                overlap = len(q_set & title_toks) / max(len(q_set), 1)
                if overlap > 0:
                    score += 0.008 * overlap
            rrf_scores[i] = score

        final_order = np.argsort(-rrf_scores)
        top_40 = [(self.docs[int(i)], float(rrf_scores[int(i)])) for i in final_order[:40]]
        return top_40[:k], top_40, (time.perf_counter() - t0) * 1000.0

    def format_hybrid_omega(self, query: str, k: int = 10, session_seen: Optional[Set[str]] = None) -> str:
        top_k, top_40, elapsed_ms = self.search_hybrid_omega(query, k=k)
        if not top_k:
            return "No relevant documents found."
        seen_before: Set[str] = set(session_seen) if session_seen is not None else set()
        shown_ids: Set[str] = {d.doc_id for d, _ in top_k}
        parts: List[str] = []
        for i, (idoc, score) in enumerate(top_k, 1):
            parts.append(
                f"{i}. {idoc.title}\n"
                f"   ID: {idoc.doc_id}\n"
                f"   Family: {idoc.family}\n"
                f"   Score: {score:.5f}\n"
                f"   Content: {idoc.content}\n"
            )

        fam_scores: Dict[str, float] = collections.defaultdict(float)
        for rank_idx, (idoc, sc) in enumerate(top_k):
            fam_scores[idoc.family] += sc * (1.0 / (1.0 + 0.1 * rank_idx))
        ranked_fams = sorted(fam_scores.keys(), key=lambda f: -fam_scores[f])

        sib_lines: List[str] = []
        fams_shown = 0
        for fam in ranked_fams:
            fdocs = self.families[fam]
            unread = [d for d in fdocs if d.doc_id not in shown_ids]
            if not unread:
                continue
            if len(fdocs) <= 18:
                sib_lines.append(
                    f"- Family `{fam}` ({len(fdocs)} total docs, {len(unread)} unread — fetch all with `KB_get_documents(family_prefix=\"{fam}\")`):"
                )
                for d in fdocs:
                    tag = "[SHOWN]" if d.doc_id in shown_ids else "[UNREAD]"
                    sib_lines.append(f"    {tag} {d.doc_id} | {d.title}")
                fams_shown += 1
                if fams_shown >= 4:
                    break
            else:
                relevant_unread = [d for d, _ in top_40 if d.family == fam and d.doc_id not in shown_ids][:8]
                if relevant_unread:
                    sib_lines.append(
                        f"- General family `{fam}` ({len(fdocs)} total docs — use `KB_browse_catalog(\"{fam}\")` or `KB_get_documents(doc_ids=[...])`):"
                    )
                    for d in relevant_unread:
                        sib_lines.append(f"    [UNREAD] {d.doc_id} | {d.title}")

        _STOP = {
            "internal", "the", "and", "for", "with", "from", "that", "this", "your",
            "how", "what", "when", "can", "are", "you", "not", "all", "about", "into",
            "customer", "user", "using", "policy", "policies", "guide", "overview",
            "complete", "general", "terms", "procedure", "protocol", "guidelines",
            "information", "understanding", "managing", "processing", "retrieving",
            "applying", "program", "options",
        }
        query_tokens: Set[str] = {t for t in _tokenize(query) if len(t) >= 3 and t not in _STOP}
        top_title_tokens: Set[str] = set()
        for idoc, _ in top_k[:5]:
            for t in _tokenize(idoc.title):
                if len(t) >= 3 and t not in _STOP:
                    top_title_tokens.add(t)

        rrf_rank_map = {d.doc_id: rank for rank, (d, _) in enumerate(top_40)}
        _PRIORITY_KEYWORDS = ("promotion", "incident", "protocol", "transfer", "tier", "eligibility", "dispute", "closure", "opening")
        internal_candidates: List[Tuple[int, int, int, IndexedDoc]] = []
        for d in self.internal_docs:
            if d.doc_id in shown_ids:
                continue
            title_low = d.title.lower()
            title_toks = {t for t in _tokenize(d.title) if len(t) >= 3 and t not in _STOP}
            weighted_ov = len(query_tokens & title_toks) * 2 + len(top_title_tokens & title_toks)
            rrf_r = rrf_rank_map.get(d.doc_id, 999)
            has_user_tool = any(not re.search(r"_\d{4}$", t) for t in d.mentioned_tools)
            is_priority = 0 if (any(pk in title_low for pk in _PRIORITY_KEYWORDS) or has_user_tool) else 1
            if weighted_ov > 0 or rrf_r < 40:
                internal_candidates.append((-weighted_ov, is_priority, rrf_r, d))
        internal_candidates.sort(key=lambda x: (x[0], x[1], x[2], x[3].doc_id))

        promoted_internal: List[IndexedDoc] = []
        remaining_internal: List[IndexedDoc] = []
        for neg_ov, _pri, _rrf_r, d in internal_candidates:
            if d.doc_id in seen_before:
                continue
            if len(promoted_internal) < 4 and (-neg_ov) >= 3 and len(d.content) <= 9000:
                promoted_internal.append(d)
                shown_ids.add(d.doc_id)
            else:
                remaining_internal.append(d)

        if promoted_internal:
            parts.append("=== AUTO-INCLUDED RELATED INTERNAL PROCEDURE DOCS ===")
            for idx_p, idoc in enumerate(promoted_internal, len(top_k) + 1):
                parts.append(
                    f"{idx_p}. {idoc.title}\n"
                    f"   ID: {idoc.doc_id}\n"
                    f"   Family: {idoc.family}\n"
                    f"   Content: {idoc.content}\n"
                )

        unread_internal = remaining_internal[:15]
        graph_seeds = [d.doc_id for d, _ in top_k[:5]] + [d.doc_id for d in promoted_internal]
        attached, linked_listing = self.expand_policy_graph(
            graph_seeds, exclude=shown_ids | seen_before, max_docs=2, max_chars=5500, per_doc_cap=4000
        )
        if attached:
            parts.append("=== AUTO-ATTACHED 1-HOP LINKED POLICY DOCS ===")
            for idx_g, (idoc, kind) in enumerate(attached, len(top_k) + len(promoted_internal) + 1):
                shown_ids.add(idoc.doc_id)
                parts.append(
                    f"{idx_g}. {idoc.title}\n"
                    f"   ID: {idoc.doc_id}\n"
                    f"   Family: {idoc.family} | Link: {kind}\n"
                    f"   Content: {idoc.content}\n"
                )
        unread_internal = [d for d in unread_internal if d.doc_id not in shown_ids]

        footer: List[str] = []
        if sib_lines:
            footer.append("=== MATCHED PRODUCT FAMILIES & SIBLING DOCUMENTS ===")
            footer.extend(sib_lines)
        if linked_listing:
            footer.append("=== OTHER LINKED POLICY DOCS (UNREAD) ===")
            for d, kind in linked_listing[:8]:
                if d.doc_id not in shown_ids:
                    footer.append(f"  - {d.doc_id} | {d.title} [link: {kind}]")
        if unread_internal:
            footer.append("=== RELATED INTERNAL PROCEDURE DOCS (UNREAD) ===")
            for d in unread_internal:
                t_hint = f" [tools: {', '.join(d.mentioned_tools[:4])}]" if d.mentioned_tools else ""
                footer.append(f"  - {d.doc_id} | {d.title}{t_hint}")

        if session_seen is not None:
            session_seen.update(shown_ids)
        out = "\n".join(parts)
        if footer:
            out += "\n" + "\n".join(footer)
        out += f"\n\n[Hybrid RRF timing: {elapsed_ms:.0f}ms]"
        return out

    def browse_catalog(self, filter_text: str = "") -> str:
        ft = (filter_text or "").strip().lower()
        if not ft:
            lines: List[str] = [
                f"=== KNOWLEDGE BASE CATALOG ({len(self.docs)} docs across {len(self.categories)} categories, {len(self.families)} families) ==="
            ]
            for cat in sorted(self.categories.keys()):
                fams = self.categories[cat]
                cat_doc_count = sum(len(self.families[f]) for f in fams)
                lines.append(f"\n[{cat}] ({len(fams)} families, {cat_doc_count} docs):")
                for fam in fams:
                    fdocs = self.families[fam]
                    total_chars = sum(len(d.content) for d in fdocs)
                    lines.append(
                        f"  - {fam} ({len(fdocs)} docs, ~{total_chars//1000}k chars) | e.g. {fdocs[0].title}"
                    )
            lines.append(f"\n=== ALL INTERNAL PROCEDURE DOCS ({len(self.internal_docs)} docs) ===")
            for d in self.internal_docs:
                t_hint = f" [tools: {', '.join(d.mentioned_tools[:4])}]" if d.mentioned_tools else ""
                lines.append(f"  - {d.doc_id} | {d.title}{t_hint}")
            return "\n".join(lines)

        tokens = [t for t in re.split(r"[\s,]+", ft) if t]
        matched_fams = [
            fam for fam in sorted(self.families.keys())
            if ft in fam.lower() or all(tok in fam.lower() for tok in tokens)
        ]
        matched_docs = [
            d for d in self.docs
            if ft in f"{d.doc_id} {d.title} {d.family}".lower()
            or all(tok in f"{d.doc_id} {d.title} {d.family}".lower() for tok in tokens)
        ]
        lines = [f"=== CATALOG FILTER: `{filter_text}` ==="]
        shown_ids: Set[str] = set()
        if matched_fams:
            lines.append(f"Matched {len(matched_fams)} families:")
            for fam in matched_fams[:15]:
                fdocs = self.families[fam]
                lines.append(f"\nFamily `{fam}` ({len(fdocs)} docs):")
                for d in fdocs:
                    shown_ids.add(d.doc_id)
                    t_hint = f" [tools: {', '.join(d.mentioned_tools[:4])}]" if d.mentioned_tools else ""
                    lines.append(f"  - {d.doc_id} | {d.title}{t_hint}")
        extra_docs = [d for d in matched_docs if d.doc_id not in shown_ids]
        if extra_docs:
            lines.append(f"\nMatched {len(extra_docs)} additional documents:")
            for d in extra_docs[:80]:
                t_hint = f" [tools: {', '.join(d.mentioned_tools[:4])}]" if d.mentioned_tools else ""
                lines.append(f"  - {d.doc_id} | {d.title}{t_hint}")
        if not matched_fams and not extra_docs:
            lines.append("No matching families or titles found. Call `KB_browse_catalog()` with empty filter_text.")
        return "\n".join(lines)

    def get_documents(
        self,
        doc_ids: Optional[List[str]] = None,
        family_prefix: str = "",
        offset: int = 0,
        limit: int = 20,
        session_seen: Optional[Set[str]] = None,
    ) -> str:
        requested: List[IndexedDoc] = []
        seen: Set[str] = set()
        missing: List[str] = []

        id_list: List[str] = []
        if isinstance(doc_ids, str):
            id_list = [x.strip() for x in doc_ids.split(",") if x.strip()]
        elif isinstance(doc_ids, (list, tuple)):
            id_list = [str(x).strip() for x in doc_ids if str(x).strip()]

        for did in id_list:
            d = self.id_to_doc.get(did) or self.id_to_doc.get(did.removesuffix(".md").removesuffix(".json"))
            if d is not None:
                if d.doc_id not in seen:
                    seen.add(d.doc_id)
                    requested.append(d)
            else:
                missing.append(did)

        fp = (family_prefix or "").strip()
        if fp:
            fam_matches = [d for d in self.docs if d.doc_id.startswith(fp) or d.family == fp]
            if not fam_matches:
                fp_low = fp.lower()
                fam_matches = [d for d in self.docs if fp_low in d.family.lower()]
            for d in fam_matches:
                if d.doc_id not in seen:
                    seen.add(d.doc_id)
                    requested.append(d)

        if not requested:
            msg = "No matching documents found."
            if missing:
                msg += f" Unknown doc_ids: {missing}."
            if fp:
                msg += f" No family matched prefix `{fp}`."
            return msg + " Use `KB_browse_catalog` or `KB_search_hybrid`."

        offset = max(0, int(offset))
        limit = max(1, min(int(limit), 25))
        slice_docs = requested[offset : offset + limit]

        max_chars = 70000
        out_parts: List[str] = []
        used_chars = 0
        returned_docs: List[IndexedDoc] = []
        deferred_docs: List[IndexedDoc] = []

        for d in slice_docs:
            block = f"=== {d.doc_id} ===\nTitle: {d.title}\nFamily: {d.family}\n{d.content}\n"
            if returned_docs and used_chars + len(block) > max_chars:
                deferred_docs.append(d)
                continue
            out_parts.append(block)
            used_chars += len(block)
            returned_docs.append(d)

        remaining = deferred_docs + requested[offset + limit :]
        header = f"[Returned {len(returned_docs)} of {len(requested)} matched document(s)]"
        if missing:
            header += f" (Unknown doc_ids skipped: {missing})"

        lines = [header, ""] + out_parts
        if remaining:
            lines.append(f"=== {len(remaining)} REMAINING DOCUMENT(S) NOT SHOWN ===")
            for d in remaining[:40]:
                lines.append(f"  - {d.doc_id} | {d.title}")

        if id_list and not fp:
            returned_ids = {d.doc_id for d in returned_docs}
            sib_notes: List[str] = []
            for fam in sorted({d.family for d in returned_docs})[:4]:
                fdocs = self.families[fam]
                if len(fdocs) <= 18:
                    unread = [d for d in fdocs if d.doc_id not in returned_ids]
                    if unread:
                        sib_notes.append(
                            f"Family `{fam}` has {len(unread)} other sibling doc(s): "
                            + ", ".join(f"{d.doc_id} ({d.title})" for d in unread[:8])
                        )
            if sib_notes:
                lines.append("=== SIBLING DOCS IN FETCHED FAMILIES ===")
                lines.extend(sib_notes)

        seen_before: Set[str] = set(session_seen) if session_seen is not None else set()
        returned_ids_all = {d.doc_id for d in returned_docs}
        attached, linked_listing = self.expand_policy_graph(
            [d.doc_id for d in returned_docs][:8],
            exclude=returned_ids_all | seen_before | {d.doc_id for d in remaining},
            max_docs=1,
            max_chars=4000,
            per_doc_cap=3500,
        )
        if attached:
            lines.append("=== AUTO-ATTACHED 1-HOP LINKED POLICY DOCS ===")
            for d, kind in attached:
                returned_ids_all.add(d.doc_id)
                lines.append(f"=== {d.doc_id} ===\nTitle: {d.title}\nFamily: {d.family} | Link: {kind}\n{d.content}\n")
        extra_links = [(d, k) for d, k in linked_listing if d.doc_id not in returned_ids_all][:6]
        if extra_links:
            lines.append("=== OTHER LINKED POLICY DOCS (UNREAD) ===")
            for d, kind in extra_links:
                lines.append(f"  - {d.doc_id} | {d.title} [link: {kind}]")
        if session_seen is not None:
            session_seen.update(returned_ids_all)
        return "\n".join(lines)

    def grep_omega(self, pattern: str, max_docs: int = 12, session_seen: Optional[Set[str]] = None) -> str:
        max_docs = max(1, min(int(max_docs), 15))
        try:
            rx = re.compile(pattern, re.IGNORECASE)
        except re.error:
            rx = re.compile(re.escape(pattern), re.IGNORECASE)

        scored: List[Tuple[int, int, IndexedDoc]] = []
        for d in self.docs:
            c_title = len(rx.findall(d.title)) + len(rx.findall(d.doc_id))
            c_body = len(rx.findall(d.content))
            if c_title + c_body > 0:
                scored.append((c_title * 3 + c_body, c_title + c_body, d))
        if not scored:
            return f"No matches found for pattern: {pattern}"

        scored.sort(key=lambda x: (-x[0], x[2].doc_id))
        show_full = min(max_docs, 8)
        lines: List[str] = [f"[KB_grep matched {len(scored)} document(s) for `{pattern}`]"]
        used_chars = 0
        actual_full = 0
        for rank, (_, raw_cnt, d) in enumerate(scored[:show_full], 1):
            block = (
                f"\n{rank}. {d.title}\n"
                f"   ID: {d.doc_id} | Family: {d.family} | Matches: {raw_cnt}\n"
                f"   Content: {d.content}\n"
            )
            if rank > 1 and used_chars + len(block) > 45000:
                break
            lines.append(block)
            used_chars += len(block)
            actual_full = rank
            if session_seen is not None:
                session_seen.add(d.doc_id)

        if len(scored) > actual_full:
            lines.append(f"\n=== ALL ADDITIONAL MATCHES ({len(scored) - actual_full} more) ===")
            for _, raw_cnt, d in scored[actual_full : actual_full + 65]:
                matched_lines = [ln.strip()[:180] for ln in d.content.splitlines() if ln.strip() and rx.search(ln)][:2]
                lines.append(f"  - {d.doc_id} | {d.title} (family={d.family}, matches={raw_cnt})")
                for ml in matched_lines:
                    lines.append(f"      > {ml}")
        return "\n".join(lines)

    def render_internal_sops(self) -> str:
        non_int_cc = [d for d in self.policy_compiler.crosscutting_docs if not d.is_internal]
        compiled_docs = list(self.internal_docs) + non_int_cc
        compiled_ids = {d.doc_id for d in compiled_docs}
        lines: List[str] = [
            f"=== PRE-COMPILED INTERNAL SOPs & CROSS-CUTTING POLICY DOCS ({len(self.internal_docs)} Internal SOPs + {len(non_int_cc)} Cross-Cutting Policies, verbatim from KB) ===",
            "Operational procedures, notices, tier tables, cross-cutting rules, and discoverable tool workflows are pre-loaded below.",
            "Still use `KB_get_documents(family_prefix=...)`, `KB_search_hybrid`, and `KB_grep` for all product-specific specifications!",
            "",
        ]
        for d in compiled_docs:
            lines.append(f"=== {d.doc_id} | {d.title} ===")
            lines.append(d.content)
            lines.append("")
        lines.append(f"=== COMPLETE QUERY-BLIND DOCUMENT TITLE INDEX ({len(self.docs) - len(compiled_docs)} docs across {len(self.families)} families) ===")
        for fam in sorted(self.families.keys()):
            non_int = [d for d in self.families[fam] if d.doc_id not in compiled_ids]
            if not non_int:
                continue
            entries = " | ".join(f"{d.doc_id.rsplit('_', 1)[-1]}:{d.title}" for d in non_int)
            lines.append(f"[{fam}] {entries}")
        return "\n".join(lines)

    def render_compact_catalog(self) -> str:
        lines: List[str] = [
            f"=== QUERY-BLIND KNOWLEDGE BASE CATALOG ({len(self.docs)} docs | {len(self.internal_docs)} Internal SOPs | {len(self.families)} Families) ===",
            "Fetch full verbatim text of any `doc_id` or `family_prefix` via `KB_get_documents`.",
            "",
            "--- INTERNAL & TOOL PROCEDURE DOCS ---",
        ]
        for d in self.internal_docs:
            t_hint = f" [tools: {', '.join(d.mentioned_tools)}]" if d.mentioned_tools else ""
            lines.append(f"- {d.doc_id} | {d.title}{t_hint}")
        lines.append("")
        lines.append("--- PRODUCT & POLICY FAMILIES BY CATEGORY ---")
        for cat in sorted(self.categories.keys()):
            fams = self.categories[cat]
            fam_entries = ", ".join(f"{f} ({len(self.families[f])})" for f in fams)
            lines.append(f"[{cat}] {fam_entries}")
        return "\n".join(lines)

    def retrieve_verifier_supplement(
        self,
        query: str,
        exclude_ids: Set[str],
        max_docs: int = 4,
        max_chars: int = 18000,
    ) -> List[IndexedDoc]:
        if not (query or "").strip():
            return []
        _, top_40, _ = self.search_hybrid_omega(query, k=10)
        q_toks = {t for t in _tokenize(query) if len(t) >= 3}

        candidates: List[Tuple[int, int, IndexedDoc]] = []
        seen: Set[str] = set()
        for rank, (d, _) in enumerate(top_40):
            if d.doc_id in exclude_ids or d.doc_id in seen:
                continue
            seen.add(d.doc_id)
            candidates.append((0 if d.is_internal else 1, rank, d))

        for d in self.internal_docs:
            if d.doc_id in exclude_ids or d.doc_id in seen:
                continue
            tool_hit = any(t.lower() in query.lower() for t in d.mentioned_tools)
            title_toks = {t for t in _tokenize(d.title) if len(t) >= 4}
            ov = len(q_toks & title_toks)
            if tool_hit or ov >= 2:
                seen.add(d.doc_id)
                candidates.append((0 if tool_hit else 1, -100 if tool_hit else 50 - ov, d))

        cc_hits = self.policy_compiler.resolve_policy_pack_for_text(
            query, exclude_ids=exclude_ids | seen, include_internal=False, max_docs=3, max_chars=9000
        )
        for rank, ccd in enumerate(cc_hits):
            if ccd.doc_id not in exclude_ids and ccd.doc_id not in seen:
                seen.add(ccd.doc_id)
                candidates.append((0, -50 + rank, ccd))

        candidates.sort(key=lambda x: (x[0], x[1], x[2].doc_id))
        chosen: List[IndexedDoc] = []
        used = 0
        for _, _, d in candidates:
            if len(chosen) >= max_docs:
                break
            if chosen and used + len(d.content) > max_chars:
                continue
            chosen.append(d)
            used += len(d.content)
        return chosen


_GLOBAL_INDEX_LOCK = threading.Lock()
_GLOBAL_INDEX: Optional[OmegaKBIndex] = None


def get_shared_kb_index(kb: KnowledgeBase) -> OmegaKBIndex:
    global _GLOBAL_INDEX
    with _GLOBAL_INDEX_LOCK:
        if _GLOBAL_INDEX is None:
            _GLOBAL_INDEX = OmegaKBIndex(kb)
        return _GLOBAL_INDEX


class KnowledgeToolsOmegaOn(KnowledgeTools):
    """Official banking tools + Omega Multi-Hop Hybrid KB Engine + Deterministic Date/Calc Helpers."""

    def __init__(self, db: TransactionalDB, kb_index: OmegaKBIndex) -> None:
        super().__init__(db)
        self._kb_index = kb_index
        self._session_seen: Set[str] = set()

    @is_tool(ToolType.READ)
    def KB_search_hybrid(self, query: str, k: int = 10) -> str:
        """Hybrid BM25 + dense semantic search (RRF) with automatic 1-hop policy links and sibling discovery."""
        return self._kb_index.format_hybrid_omega(query, k=k, session_seen=self._session_seen)

    @is_tool(ToolType.READ)
    def KB_browse_catalog(self, filter_text: str = "") -> str:
        """Browse the knowledge base catalog of categories, product families, and Internal procedure docs."""
        return self._kb_index.browse_catalog(filter_text=filter_text)

    @is_tool(ToolType.READ)
    def KB_get_documents(
        self,
        doc_ids: Optional[List[str]] = None,
        family_prefix: str = "",
        offset: int = 0,
        limit: int = 20,
    ) -> str:
        """Fetch full verbatim text of specific doc_ids and/or an entire product family prefix in one call."""
        return self._kb_index.get_documents(
            doc_ids=doc_ids,
            family_prefix=family_prefix,
            offset=offset,
            limit=limit,
            session_seen=self._session_seen,
        )

    @is_tool(ToolType.READ)
    def KB_grep(self, pattern: str, max_docs: int = 12) -> str:
        """Case-insensitive regex or literal search across all KB document IDs, titles, and full text."""
        return self._kb_index.grep_omega(pattern=pattern, max_docs=max_docs, session_seen=self._session_seen)

    @is_tool(ToolType.READ)
    def calculate_date_difference(self, start_date: str, end_date: str) -> str:
        """Deterministically compute exact calendar days, complete months/years, and Mon-Fri weekdays between two dates."""
        return calc_tools.date_difference_report(start_date, end_date)

    @is_tool(ToolType.READ)
    def add_days_to_date(self, date: str, days: int, business_days: bool = False) -> str:
        """Deterministically add or subtract calendar days or Mon-Fri business days from a date."""
        return calc_tools.add_days_report(date, days, business_days)

    @is_tool(ToolType.READ)
    def calculate(self, expression: str) -> str:
        """Deterministically evaluate one or a semicolon/newline-separated batch of arithmetic expressions."""
        return calc_tools.calculate_report(expression)
