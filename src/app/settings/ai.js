import { getModels, addModel, removeModel, syncModelsFromConfig, onModelsChange } from '../model-list.js';
import * as ipc from '../ipc.js';
import { t as tr } from '../i18n.js';
import { row, toggle, setToggle } from './controls.js';
import { profileControls } from './model-profiles.js';

export function buildAiSection(signal) {
  const wrap = document.createElement('div');

  const baseInput = document.createElement('input');
  baseInput.type = 'text';
  baseInput.placeholder = tr('set.baseUrlPlaceholder');
  baseInput.spellcheck = false;

  const modelInput = document.createElement('input');
  modelInput.type = 'text';
  modelInput.id = 'ai-add-model-input';
  modelInput.placeholder = tr('set.modelPlaceholder');
  modelInput.spellcheck = false;
  modelInput.setAttribute('list', 'ai-model-list');
  const modelList = document.createElement('datalist');
  modelList.id = 'ai-model-list';

  const fetchBtn = document.createElement('button');
  fetchBtn.className = 'mini-btn';
  fetchBtn.textContent = tr('set.fetchModels');
  fetchBtn.title = tr('set.fetchModelsHint');

  const extraInput = document.createElement('input');
  extraInput.type = 'text';
  extraInput.placeholder = '{}';
  extraInput.spellcheck = false;
  extraInput.title = tr('set.extraBodyHint');

  const skipToggle = toggle(false);

  const keyInput = document.createElement('input');
  keyInput.type = 'password';
  keyInput.placeholder = tr('set.keyPlaceholder');
  keyInput.spellcheck = false;
  keyInput.title = tr('set.keyDesc');

  // 联网搜索（Tavily）API Key：空白表示保持原 key 不变
  const searchKeyInput = document.createElement('input');
  searchKeyInput.type = 'password';
  searchKeyInput.placeholder = tr('set.searchKeyPlaceholder');
  searchKeyInput.spellcheck = false;
  searchKeyInput.title = tr('set.searchKeyHint');

  // 可选语义向量检索（Embedding）：兼容 OpenAI / Ollama /v1/embeddings
  const embToggle = toggle(false);
  const embBaseInput = document.createElement('input');
  embBaseInput.type = 'text';
  embBaseInput.placeholder = tr('set.embBaseUrlPlaceholder');
  embBaseInput.spellcheck = false;
  embBaseInput.title = tr('set.embBaseUrlDesc');
  const embModelInput = document.createElement('input');
  embModelInput.type = 'text';
  embModelInput.placeholder = tr('set.embModelPlaceholder');
  embModelInput.spellcheck = false;
  const embKeyInput = document.createElement('input');
  embKeyInput.type = 'password';
  embKeyInput.placeholder = tr('set.embKeyPlaceholder');
  embKeyInput.spellcheck = false;
  embKeyInput.title = tr('set.embKeyDesc');

  // 可选交叉重排（Rerank）：兼容 Cohere / SiliconFlow / Jina / BGE / vLLM / TEI /rerank
  const rerankToggle = toggle(false);
  const rerankBaseInput = document.createElement('input');
  rerankBaseInput.type = 'text';
  rerankBaseInput.placeholder = tr('set.rerankBaseUrlPlaceholder');
  rerankBaseInput.spellcheck = false;
  rerankBaseInput.title = tr('set.rerankBaseUrlDesc');
  const rerankModelInput = document.createElement('input');
  rerankModelInput.type = 'text';
  rerankModelInput.placeholder = tr('set.rerankModelPlaceholder');
  rerankModelInput.spellcheck = false;
  const rerankKeyInput = document.createElement('input');
  rerankKeyInput.type = 'password';
  rerankKeyInput.placeholder = tr('set.rerankKeyPlaceholder');
  rerankKeyInput.spellcheck = false;
  rerankKeyInput.title = tr('set.rerankKeyDesc');

  const saveBtn = document.createElement('button');
  saveBtn.className = 'btn';
  saveBtn.textContent = tr('set.saveAndTest');

  const status = document.createElement('div');
  status.className = 'ai-config-note';
  const result = document.createElement('div');
  result.className = 'ai-config-note';

  const wideRow = (label, desc, ...nodes) => {
    const holder = document.createElement('div');
    holder.style.cssText = 'display:flex;align-items:center;gap:8px;width:320px';
    nodes.forEach((n) => holder.appendChild(n));
    const r = row(label, desc, holder);
    r.querySelector('.set-control').style.width = '320px';
    return r;
  };

  const subhead = (text) => {
    const h = document.createElement('div');
    h.className = 'ai-subhead';
    h.textContent = text;
    return h;
  };

  const createProfileBar = profileControls(result, applyConfigToForm);
  const llmProfileBar = createProfileBar('llm', {
    getForm: () => ({ baseUrl: baseInput.value, model: modelInput.value, apiKey: keyInput.value }),
    clearKeyInput: () => { keyInput.value = ''; },
    onApplied: (p) => {
      if (p && p.model) addModel(p.model);
      renderModelChips();
    },
  });
  const embProfileBar = createProfileBar('embedding', {
    getForm: () => ({ baseUrl: embBaseInput.value, model: embModelInput.value, apiKey: embKeyInput.value }),
    clearKeyInput: () => { embKeyInput.value = ''; },
  });
  const rerankProfileBar = createProfileBar('reranker', {
    getForm: () => ({ baseUrl: rerankBaseInput.value, model: rerankModelInput.value, apiKey: rerankKeyInput.value }),
    clearKeyInput: () => { rerankKeyInput.value = ''; },
  });

  wrap.appendChild(subhead(tr('set.aiGroupLlm')));
  wrap.appendChild(wideRow(tr('set.profileSavedRow'), '', llmProfileBar.el));
  wrap.appendChild(wideRow(tr('set.baseUrl'), '', baseInput));

  // 已添加模型清单：点名称选用，点 × 删除
  const chips = document.createElement('div');
  chips.className = 'ai-model-chips';

  // 添加模型：输入模型 ID 后点「添加」，或从接口拉取后填入
  const addRow = document.createElement('div');
  addRow.className = 'ai-model-add';
  addRow.id = 'ai-add-model';
  const addBtn = document.createElement('button');
  addBtn.className = 'mini-btn';
  addBtn.type = 'button';
  addBtn.textContent = tr('add');
  addBtn.title = tr('set.addModelHint');
  addRow.appendChild(modelInput);
  addRow.appendChild(addBtn);
  addRow.appendChild(fetchBtn);

  wrap.appendChild(wideRow(tr('set.model'), '', chips));
  wrap.appendChild(wideRow(tr('set.addModelRow'), '', addRow));
  wrap.appendChild(wideRow('API Key', '', keyInput));
  wrap.appendChild(wideRow(tr('set.searchKey'), tr('set.searchKeyDesc'), searchKeyInput));
  wrap.appendChild(
    wideRow(tr('set.extraBody'), tr('set.extraBodyDesc'), extraInput)
  );
  wrap.appendChild(wideRow(tr('set.skipTemp'), tr('set.skipTempDesc'), skipToggle));

  wrap.appendChild(subhead(tr('set.aiGroupEmbedding')));
  wrap.appendChild(wideRow(tr('set.embEnable'), tr('set.embEnableDesc'), embToggle));
  wrap.appendChild(wideRow(tr('set.profileSavedRow'), '', embProfileBar.el));
  wrap.appendChild(wideRow(tr('set.embBaseUrl'), '', embBaseInput));
  wrap.appendChild(wideRow(tr('set.embModel'), tr('set.embModelDesc'), embModelInput));
  wrap.appendChild(wideRow(tr('set.embKey'), '', embKeyInput));

  wrap.appendChild(subhead(tr('set.aiGroupReranker')));
  wrap.appendChild(wideRow(tr('set.rerankEnable'), tr('set.rerankEnableDesc'), rerankToggle));
  wrap.appendChild(wideRow(tr('set.profileSavedRow'), '', rerankProfileBar.el));
  wrap.appendChild(wideRow(tr('set.rerankBaseUrl'), '', rerankBaseInput));
  wrap.appendChild(wideRow(tr('set.rerankModel'), '', rerankModelInput));
  wrap.appendChild(wideRow(tr('set.rerankKey'), '', rerankKeyInput));
  wrap.appendChild(result);
  wrap.appendChild(status);

  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;justify-content:flex-end;padding-top:8px';
  actions.appendChild(saveBtn);
  wrap.appendChild(actions);

  function renderModelChips() {
    const list = getModels();
    const current = modelInput.value.trim();
    chips.innerHTML = '';
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'ai-model-chips-empty';
      empty.textContent = tr('set.noModels');
      chips.appendChild(empty);
    }
    list.forEach((name) => {
      const chip = document.createElement('div');
      chip.className = 'ai-model-chip' + (name === current ? ' on' : '');
      const label = document.createElement('button');
      label.type = 'button';
      label.className = 'ai-model-chip-name';
      label.textContent = name;
      label.title = tr('set.setCurrentModel');
      label.addEventListener('click', () => {
        modelInput.value = name;
        result.textContent = '';
        renderModelChips();
      });
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'ai-model-chip-x';
      x.textContent = '×';
      x.title = tr('set.removeFromList');
      x.addEventListener('click', () => removeModel(name));
      chip.appendChild(label);
      chip.appendChild(x);
      chips.appendChild(chip);
    });
    // 候选下拉与清单同步
    modelList.innerHTML = '';
    list.forEach((name) => {
      const o = document.createElement('option');
      o.value = name;
      modelList.appendChild(o);
    });
  }

  signal.addEventListener('abort', onModelsChange(renderModelChips), { once: true });
  modelInput.addEventListener('input', renderModelChips);

  function addCurrentModel() {
    const name = modelInput.value.trim();
    if (!name) {
      result.style.color = 'var(--text-faint)';
      result.textContent = tr('set.addFirst');
      return;
    }
    const isNew = addModel(name);
    renderModelChips();
    result.style.color = 'var(--accent)';
    result.textContent = isNew ? tr('set.modelAdded', { n: name }) : tr('set.modelExists');
  }
  addBtn.addEventListener('click', addCurrentModel);
  modelInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addCurrentModel();
    }
  });

  function applyConfigToForm(aiCfg) {
    baseInput.value = aiCfg.base_url || '';
    modelInput.value = aiCfg.model || '';
    keyInput.value = '';
    keyInput.placeholder = aiCfg.has_key ? tr('set.keySaved', { k: aiCfg.key_hint }) : tr('set.keyPlaceholder2');
    searchKeyInput.value = '';
    searchKeyInput.placeholder = aiCfg.has_search_key
      ? tr('set.keySaved', { k: aiCfg.search_key_hint }) : tr('set.searchKeyPlaceholder');
    extraInput.value = aiCfg.extra_body || '{}';
    setToggle(skipToggle, aiCfg.skip_temperature);
    setToggle(embToggle, aiCfg.embedding_enabled);
    embBaseInput.value = aiCfg.embedding_base_url || '';
    embModelInput.value = aiCfg.embedding_model || '';
    embKeyInput.value = '';
    embKeyInput.placeholder = aiCfg.has_embedding_key
      ? tr('set.keySaved', { k: aiCfg.embedding_key_hint }) : tr('set.embKeyPlaceholder');
    setToggle(rerankToggle, aiCfg.rerank_enabled);
    rerankBaseInput.value = aiCfg.rerank_base_url || '';
    rerankModelInput.value = aiCfg.rerank_model || '';
    rerankKeyInput.value = '';
    rerankKeyInput.placeholder = aiCfg.has_rerank_key
      ? tr('set.keySaved', { k: aiCfg.rerank_key_hint }) : tr('set.rerankKeyPlaceholder');
    const profs = aiCfg.profiles || {};
    const activeProfs = aiCfg.active_profiles || {};
    llmProfileBar.render(profs.llm || [], activeProfs.llm || '');
    embProfileBar.render(profs.embedding || [], activeProfs.embedding || '');
    rerankProfileBar.render(profs.reranker || [], activeProfs.reranker || '');
    syncModelsFromConfig(aiCfg.model);
    renderModelChips();
  }

  async function load() {
    try {
      applyConfigToForm(await ipc.aiConfigGet());
      status.textContent = '';
    } catch (e) {
      status.textContent = tr('set.readConfigFail') + ipc.describeError(e);
    }
  }

  fetchBtn.addEventListener('click', async () => {
    fetchBtn.disabled = true;
    result.style.color = 'var(--text-faint)';
    result.textContent = tr('set.fetchingModels');
    try {
      // 先落盘当前地址与 Key，Rust 侧才有配置可读
      await ipc.aiConfigSet({
        provider: 'custom',
        baseUrl: baseInput.value,
        model: modelInput.value,
        apiKey: keyInput.value || null,
        searchApiKey: searchKeyInput.value || null,
        searchApiUrl: 'https://api.tavily.com/search',
        temperature: 0.3,
        maxTokens: 4096,
        extraBody: extraInput.value || '{}',
        skipTemperature: skipToggle.classList.contains('on'),
        embeddingEnabled: embToggle.classList.contains('on'),
        embeddingBaseUrl: embBaseInput.value,
        embeddingModel: embModelInput.value,
        embeddingApiKey: embKeyInput.value || null,
        rerankEnabled: rerankToggle.classList.contains('on'),
        rerankBaseUrl: rerankBaseInput.value,
        rerankModel: rerankModelInput.value,
        rerankApiKey: rerankKeyInput.value || null,
      });
      const list = await ipc.aiModels();
      modelList.innerHTML = '';
      list.forEach((m) => {
        const o = document.createElement('option');
        o.value = m;
        modelList.appendChild(o);
      });
      result.style.color = 'var(--accent)';
      result.textContent = tr('set.fetchedModels', { n: list.length });
      if (!modelInput.value) modelInput.value = list[0];
    } catch (e) {
      result.style.color = '#e5484d';
      result.textContent = tr('set.fetchFail') + ipc.describeError(e);
    } finally {
      fetchBtn.disabled = false;
    }
  });

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    result.style.color = 'var(--text-faint)';
    result.textContent = tr('set.testingConnection');
    try {
      await ipc.aiConfigSet({
        provider: 'custom',
        baseUrl: baseInput.value,
        model: modelInput.value,
        apiKey: keyInput.value || null,
        searchApiKey: searchKeyInput.value || null,
        searchApiUrl: 'https://api.tavily.com/search',
        temperature: 0.3,
        maxTokens: 4096,
        extraBody: extraInput.value || '{}',
        skipTemperature: skipToggle.classList.contains('on'),
        embeddingEnabled: embToggle.classList.contains('on'),
        embeddingBaseUrl: embBaseInput.value,
        embeddingModel: embModelInput.value,
        embeddingApiKey: embKeyInput.value || null,
        rerankEnabled: rerankToggle.classList.contains('on'),
        rerankBaseUrl: rerankBaseInput.value,
        rerankModel: rerankModelInput.value,
        rerankApiKey: rerankKeyInput.value || null,
      });
      addModel(modelInput.value.trim());
      const r = await ipc.aiTest();
      result.style.color = 'var(--accent)';
      let msg = tr('set.connectionOk', { m: r.model, ms: r.latency_ms });
      if (embToggle.classList.contains('on')) {
        try {
          const er = await ipc.aiEmbeddingTest();
          msg += tr('set.embTestOk', { m: er.model, d: er.dim, ms: er.latency_ms });
        } catch (embErr) {
          msg += tr('set.embTestFail', { e: ipc.describeError(embErr) });
        }
      }
      if (rerankToggle.classList.contains('on')) {
        try {
          const rr = await ipc.aiRerankTest();
          msg += tr('set.rerankTestOk', { m: rr.model, ms: rr.latency_ms });
        } catch (rrErr) {
          msg += tr('set.rerankTestFail', { e: ipc.describeError(rrErr) });
        }
      }
      result.textContent = msg;
      keyInput.value = '';
      searchKeyInput.value = '';
      embKeyInput.value = '';
      rerankKeyInput.value = '';
      load();
    } catch (e) {
      result.style.color = '#e5484d';
      result.textContent = tr('set.testFail') + ipc.describeError(e);
    } finally {
      saveBtn.disabled = false;
    }
  });

  load();
  return wrap;
}
