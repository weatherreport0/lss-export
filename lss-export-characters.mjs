import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const API_BASE = 'https://api.longstoryshort.app';
const CONFIG_FILE = 'lss-character-jobs.json';
const DEFAULT_PLAYERS_ROOT = process.env.KANKA_PLAYERS_DIR || 'G:\\Coding\\kanka-develop\\campaign-scenarios\\Players';

main().catch((error) => {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
});

async function main() {
  if (process.argv.includes('--reformat-existing')) {
    await reformatExistingExports(path.resolve(process.cwd(), 'exports'));
    return;
  }

  const configPath = path.resolve(process.cwd(), CONFIG_FILE);
  const jobs = await readJobs(configPath);
  const activeJobs = jobs.filter((job) => String(job.url || '').trim());

  if (!activeJobs.length) {
    throw new Error(`No LSS links found in ${CONFIG_FILE}. Fill the "url" fields first.`);
  }

  const jwt = normalizeJwt(process.env.LSS_JWT || await readSecret('Paste lss-jwt cookie value: '));
  if (!jwt) {
    throw new Error('Missing lss-jwt value.');
  }

  console.log(`Found ${activeJobs.length} character job(s).`);

  for (const [index, job] of activeJobs.entries()) {
    const id = extractCharacterId(job.url);
    if (!id) {
      throw new Error(`Job ${index + 1}: cannot find a 24-character LSS id in "${job.url}".`);
    }

    const outDir = path.resolve(process.cwd(), job.outDir || path.join('exports', id));
    console.log(`\n[${index + 1}/${activeJobs.length}] ${id}`);
    console.log(`Output: ${outDir}`);

    const character = await fetchCharacter(id, jwt);
    const saved = await saveCharacter({ character, id, sourceUrl: job.url, outDir, jwt });
    await writePlayerDiscussionCopy({
      job,
      characterName: saved.name,
      summary: saved.compactMarkdown,
      exportDir: saved.outDir,
    });

    const name = saved.name || id;
    console.log(`Saved: ${name}`);
  }

  console.log('\nDone.');
}

async function reformatExistingExports(exportsRoot) {
  const jwt = normalizeJwt(process.env.LSS_JWT || '');
  const jobs = await readJobsIfPresent(path.resolve(process.cwd(), CONFIG_FILE));
  const jobsById = new Map();
  const jobsByOutDir = new Map();
  for (const job of jobs) {
    const id = extractCharacterId(job.url);
    if (id) {
      jobsById.set(id, job);
    }
    if (job.outDir) {
      jobsByOutDir.set(path.resolve(process.cwd(), job.outDir), job);
    }
  }

  const entries = await readdir(exportsRoot, { withFileTypes: true });
  const exportDirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(exportsRoot, entry.name));

  if (!exportDirs.length) {
    throw new Error(`No export directories found in ${exportsRoot}.`);
  }

  let count = 0;
  for (const outDir of exportDirs) {
    let character;
    try {
      character = JSON.parse(await readFile(path.join(outDir, 'character.raw.json'), 'utf8'));
    } catch {
      continue;
    }

    const source = await readSourceFile(path.join(outDir, 'source.txt'));
    const id = character?._id || extractCharacterId(source.sourceUrl) || path.basename(outDir);
    const saved = await saveCharacter({
      character,
      id,
      sourceUrl: source.sourceUrl || '',
      outDir,
      jwt,
    });
    const job = jobsById.get(id) || jobsByOutDir.get(path.resolve(outDir));
    if (job?.player || job?.playerName || job?.discussionOutDir) {
      await writePlayerDiscussionCopy({
        job,
        characterName: saved.name,
        summary: saved.compactMarkdown,
        exportDir: saved.outDir,
      });
    }
    count += 1;
  }

  if (!count) {
    throw new Error(`No character.raw.json files found under ${exportsRoot}.`);
  }

  console.log(`Reformatted ${count} existing export(s).`);
}

async function readJobsIfPresent(configPath) {
  try {
    return await readJobs(configPath);
  } catch {
    return [];
  }
}

async function readSourceFile(sourcePath) {
  try {
    const raw = await readFile(sourcePath, 'utf8');
    return Object.fromEntries(
      raw
        .split(/\r?\n/)
        .map((line) => line.match(/^([^=]+)=(.*)$/))
        .filter(Boolean)
        .map((match) => [match[1], match[2]])
    );
  } catch {
    return {};
  }
}

async function readJobs(configPath) {
  let raw;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Config file not found: ${configPath}`);
    }
    throw error;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('config root must be an array');
    }
    return parsed;
  } catch (error) {
    throw new Error(`Cannot parse ${CONFIG_FILE}: ${error.message}`);
  }
}

function extractCharacterId(value) {
  const text = String(value || '').trim();
  const direct = text.match(/^[0-9a-f]{24}$/i);
  if (direct) {
    return direct[0];
  }

  const fromUrl = text.match(/\/([0-9a-f]{24})(?:[/?#]|$)/i);
  return fromUrl ? fromUrl[1] : null;
}

function normalizeJwt(value) {
  let text = String(value || '').trim();
  const cookieMatch = text.match(/(?:^|;\s*)lss-jwt=([^;]+)/i);
  if (cookieMatch) {
    text = cookieMatch[1];
  }

  text = text.replace(/^Bearer\s+/i, '').replace(/^"|"$/g, '').trim();

  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

async function fetchCharacter(id, jwt) {
  const url = `${API_BASE}/character/${id}/`;
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${jwt}`,
      'Content-Type': 'application/json',
    },
  });

  const body = await response.text();
  let parsed;
  try {
    parsed = body ? JSON.parse(body) : null;
  } catch {
    parsed = body;
  }

  if (!response.ok) {
    const message = typeof parsed === 'object' && parsed?.message ? parsed.message : body;
    throw new Error(`LSS API returned ${response.status} for ${id}: ${message}`);
  }

  return parsed;
}

async function saveCharacter({ character, id, sourceUrl, outDir, jwt = '' }) {
  await mkdir(outDir, { recursive: true });

  const exportedAt = new Date().toISOString();
  const sheet = parseCharacterSheet(character);
  const name = getValue(sheet, ['name']) || id;
  const parsedCharacter = {
    ...character,
    data: sheet,
  };
  const meta = {
    id,
    name,
    sourceUrl,
    apiUrl: `${API_BASE}/character/${id}/`,
    exportedAt,
    exporter: 'lss-export-characters.mjs',
  };
  const linkedData = await readReusableLinkedData(outDir, jwt)
    || await collectLinkedData({ character: parsedCharacter, sheet, jwt });
  linkedData.assets = {
    avatar: await downloadAvatarFiles({ sheet, outDir }),
  };
  const important = buildImportantSnapshot({ meta, character: parsedCharacter, sheet, linkedData });
  const compact = buildCompactSnapshot({ meta, sheet, linkedData, important });
  const completePackage = {
    meta,
    compact,
    important,
    character: parsedCharacter,
    linkedData,
  };
  const rawJson = JSON.stringify(character, null, 2);
  const parsedJson = JSON.stringify(parsedCharacter, null, 2);
  const flatText = flatten(parsedCharacter).join('\n') + '\n';
  const everythingJson = JSON.stringify(completePackage, null, 2);
  const everythingFlatText = flatten(completePackage).join('\n') + '\n';
  const summary = renderSummary({ character, sheet, id, sourceUrl, exportedAt, linkedData });
  const discussionMarkdown = renderEverythingMarkdown({
    summary,
    completePackage,
    everythingFlatText,
  });
  const compactMarkdown = renderCompactMarkdown(compact);
  const source = [
    `sourceUrl=${sourceUrl}`,
    `apiUrl=${API_BASE}/character/${id}/`,
    `exportedAt=${exportedAt}`,
    '',
  ].join('\n');

  await writeFile(path.join(outDir, 'character.raw.json'), rawJson + '\n', 'utf8');
  await writeFile(path.join(outDir, 'character.parsed.json'), parsedJson + '\n', 'utf8');
  await writeFile(path.join(outDir, 'character.flattened.txt'), flatText, 'utf8');
  await writeFile(path.join(outDir, 'character.summary.md'), summary, 'utf8');
  await writeFile(path.join(outDir, 'character.compact.md'), compactMarkdown, 'utf8');
  await writeFile(path.join(outDir, 'character.complete.json'), everythingJson + '\n', 'utf8');
  await writeFile(path.join(outDir, 'character.everything.json'), everythingJson + '\n', 'utf8');
  await writeFile(path.join(outDir, 'character.everything.flattened.txt'), everythingFlatText, 'utf8');
  await writeFile(path.join(outDir, 'character.everything.md'), discussionMarkdown, 'utf8');
  await writeFile(path.join(outDir, 'source.txt'), source, 'utf8');
  await writeLinkedDataFiles(outDir, linkedData);

  return {
    name,
    summary,
    discussionMarkdown,
    compactMarkdown,
    outDir,
  };
}

async function collectLinkedData({ character, sheet, jwt }) {
  const edition = getCharacterEdition(character, sheet);
  const spellSettings = character?.spells || {};
  const preparedIds = uniqueStrings(spellSettings.prepared);
  const bookIds = uniqueStrings(spellSettings.book);
  const allSpellIds = uniqueStrings([...preparedIds, ...bookIds]);
  const classes = getSpellClasses(sheet);
  const linkedData = {
    edition,
    hasJwt: Boolean(jwt),
    objectIds: collectObjectIdPaths(character),
    spells: {
      preparedIds,
      bookIds,
      classes,
      preparedFull: null,
      bookFull: null,
      customGrimoire: null,
      availableByClasses: null,
      individual: {},
    },
    endpoints: {},
  };

  if (!jwt) {
    linkedData.warning = 'LSS_JWT is missing, so linked API data was not fetched. Run export-lss-characters-with-browser-login.bat for a full export.';
    return linkedData;
  }

  if (preparedIds.length) {
    linkedData.spells.preparedFull = await fetchSpellListWithFallback(preparedIds, jwt, edition);
  }

  if (bookIds.length) {
    linkedData.spells.bookFull = await fetchSpellListWithFallback(bookIds, jwt, edition);
  }

  linkedData.spells.customGrimoire = await fetchApiJson(`/spells/?edition=${encodeURIComponent(edition)}`, jwt);

  if (classes.length) {
    linkedData.spells.availableByClasses = await fetchApiJson(`/spells/available/?classes=${classes.join(',')}&edition=${encodeURIComponent(edition)}`, jwt);
  }

  for (const spellId of allSpellIds) {
    linkedData.spells.individual[spellId] = await fetchFirstSuccessfulApiJson(buildSpellEndpointPaths(spellId, edition), jwt);
  }

  return linkedData;
}

async function fetchSpellListWithFallback(ids, jwt, edition) {
  const attempts = [];
  for (const nextEdition of spellEditionFallbacks(edition)) {
    const editionParam = nextEdition ? `&edition=${encodeURIComponent(nextEdition)}` : '';
    const result = await fetchApiJson(`/spells/list/?ids=${ids.join(',')}${editionParam}&full=true`, jwt);
    attempts.push(result);
    if (result.ok && extractSpellObjects(result.data).length) {
      return {
        ...result,
        selectedEdition: nextEdition,
        attempts,
      };
    }
  }

  return attempts[0] ? { ...attempts[0], attempts } : null;
}

function buildSpellEndpointPaths(spellId, edition) {
  return spellEditionFallbacks(edition).flatMap((nextEdition) => {
    const editionParam = nextEdition ? `edition=${encodeURIComponent(nextEdition)}` : '';
    const separator = editionParam ? '&' : '';
    return [
      `/spells/${spellId}?${editionParam}`,
      `/spells/${spellId}?srd=true${separator}${editionParam}`,
    ];
  });
}

function spellEditionFallbacks(edition) {
  return uniqueStrings([edition, '2024', '2014', '']);
}

async function readReusableLinkedData(outDir, jwt) {
  if (jwt) {
    return null;
  }

  try {
    const raw = await readFile(path.join(outDir, 'character.complete.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.linkedData?.hasJwt) {
      return parsed.linkedData;
    }
  } catch {
    // No reusable linked data yet.
  }

  const linkedDir = path.join(outDir, 'linked-data');
  const existingIndex = await readJsonFileIfExists(path.join(linkedDir, 'linked-data.index.json')) || {};
  const preparedFull = await readJsonFileIfExists(path.join(linkedDir, 'spells.prepared.full.json'));
  const bookFull = await readJsonFileIfExists(path.join(linkedDir, 'spells.book.full.json'));
  const customGrimoire = await readJsonFileIfExists(path.join(linkedDir, 'spells.custom-grimoire.json'));
  const availableByClasses = await readJsonFileIfExists(path.join(linkedDir, 'spells.available-by-classes.json'));
  const individual = await readJsonFileIfExists(path.join(linkedDir, 'spells.individual.json'));
  const hasReusableSpells = [preparedFull, bookFull, customGrimoire, availableByClasses, individual]
    .some((value) => extractSpellObjects(value?.data ?? value).length);

  if (hasReusableSpells) {
    return {
      edition: existingIndex.edition || '',
      hasJwt: true,
      objectIds: existingIndex.objectIds || [],
      spells: {
        preparedIds: existingIndex.spells?.preparedIds || [],
        bookIds: existingIndex.spells?.bookIds || [],
        classes: existingIndex.spells?.classes || [],
        preparedFull: preparedFull || existingIndex.spells?.preparedFull || null,
        bookFull: bookFull || existingIndex.spells?.bookFull || null,
        customGrimoire: customGrimoire || existingIndex.spells?.customGrimoire || null,
        availableByClasses: availableByClasses || existingIndex.spells?.availableByClasses || null,
        individual: individual || existingIndex.spells?.individual || {},
      },
      endpoints: existingIndex.endpoints || {},
      assets: existingIndex.assets || {},
      reusedFromLinkedDataFiles: true,
    };
  }

  return null;
}

async function readJsonFileIfExists(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function fetchFirstSuccessfulApiJson(paths, jwt) {
  const attempts = [];
  for (const apiPath of paths) {
    const result = await fetchApiJson(apiPath, jwt);
    attempts.push(result);
    if (result.ok) {
      return {
        ok: true,
        selectedUrl: result.url,
        attempts,
        data: result.data,
      };
    }
  }

  return {
    ok: false,
    attempts,
  };
}

async function fetchApiJson(apiPath, jwt) {
  const url = `${API_BASE}${apiPath}`;
  try {
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
    });
    const contentType = response.headers.get('content-type') || '';
    const body = await response.text();
    const parsed = contentType.includes('application/json') ? parseJsonMaybe(body) : null;

    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      url,
      contentType,
      data: parsed ?? body,
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      statusText: 'Fetch failed',
      url,
      error: error.message,
    };
  }
}

async function downloadAvatarFiles({ sheet, outDir }) {
  const avatar = sheet?.avatar;
  if (!avatar || typeof avatar !== 'object') {
    return [];
  }

  const results = [];
  for (const [kind, url] of Object.entries(avatar)) {
    if (!url) {
      continue;
    }

    const extension = kind.match(/^[a-z0-9]+$/i) ? kind : 'image';
    const fileName = `avatar.${extension}`;
    const filePath = path.join(outDir, fileName);
    try {
      const response = await fetch(url);
      if (!response.ok) {
        results.push({ kind, url, ok: false, status: response.status, statusText: response.statusText });
        continue;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      await writeFile(filePath, bytes);
      results.push({ kind, url, ok: true, file: filePath, bytes: bytes.length, contentType: response.headers.get('content-type') || '' });
    } catch (error) {
      results.push({ kind, url, ok: false, error: error.message });
    }
  }

  return results;
}

async function writeLinkedDataFiles(outDir, linkedData) {
  const linkedDir = path.join(outDir, 'linked-data');
  await mkdir(linkedDir, { recursive: true });
  await writeFile(path.join(linkedDir, 'linked-data.index.json'), JSON.stringify(linkedData, null, 2) + '\n', 'utf8');

  const spells = linkedData.spells || {};
  await writeJsonIfPresent(path.join(linkedDir, 'spells.prepared.full.json'), spells.preparedFull);
  await writeJsonIfPresent(path.join(linkedDir, 'spells.book.full.json'), spells.bookFull);
  await writeJsonIfPresent(path.join(linkedDir, 'spells.custom-grimoire.json'), spells.customGrimoire);
  await writeJsonIfPresent(path.join(linkedDir, 'spells.available-by-classes.json'), spells.availableByClasses);
  await writeJsonIfPresent(path.join(linkedDir, 'spells.individual.json'), spells.individual);
  await writeFile(path.join(linkedDir, 'object-ids.txt'), renderObjectIds(linkedData.objectIds), 'utf8');
}

async function writeJsonIfPresent(filePath, value) {
  if (value === undefined || value === null) {
    return;
  }
  await writeFile(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

async function writePlayerDiscussionCopy({ job, characterName, summary, exportDir }) {
  const player = cleanName(job.player || job.playerName || '');
  const targetDir = job.discussionOutDir
    ? path.resolve(process.cwd(), job.discussionOutDir)
    : player
      ? path.join(DEFAULT_PLAYERS_ROOT, safeFileName(player))
      : '';

  if (!targetDir) {
    return;
  }

  await mkdir(targetDir, { recursive: true });
  const filePath = path.join(targetDir, `${safeFileName(characterName)}.for-discussion.md`);
  const compactPath = path.join(targetDir, `${safeFileName(characterName)}.compact.md`);
  const completeJsonPath = path.join(targetDir, `${safeFileName(characterName)}.complete.json`);
  await writeFile(filePath, summary, 'utf8');
  await writeFile(compactPath, summary, 'utf8');
  await copyFileIfExists(path.join(exportDir, 'character.complete.json'), completeJsonPath);
  console.log(`Discussion copy: ${filePath}`);
  console.log(`Compact copy: ${compactPath}`);
  console.log(`Complete JSON copy: ${completeJsonPath}`);
}

async function copyFileIfExists(source, destination) {
  try {
    const info = await stat(source);
    if (!info.isFile()) {
      return;
    }
    await copyFile(source, destination);
  } catch {
    // Optional export artifact.
  }
}

function renderSummary({ sheet, id, sourceUrl, exportedAt, linkedData }) {
  const name = getValue(sheet, ['name']) || id;
  const rows = [
    ['ID', id],
    ['Источник', sourceUrl],
    ['Экспорт', exportedAt],
    ['Игрок', getValue(sheet, ['info', 'playerName'])],
    ['Раса', getValue(sheet, ['info', 'race'])],
    ['Класс', getValue(sheet, ['info', 'charClass'])],
    ['Подкласс', getValue(sheet, ['info', 'charSubclass'])],
    ['Уровень', getValue(sheet, ['info', 'level'])],
    ['Предыстория', getValue(sheet, ['info', 'background'])],
    ['Мировоззрение', getValue(sheet, ['info', 'alignment'])],
    ['Опыт', getValue(sheet, ['info', 'experience'])],
    ['КД', getValue(sheet, ['vitality', 'ac'])],
    ['Хиты', formatHp(sheet)],
    ['Скорость', getValue(sheet, ['vitality', 'speed'])],
    ['Кость хитов', getValue(sheet, ['vitality', 'hit-die'])],
  ].filter(([, value]) => value !== undefined && value !== null && String(value) !== '');

  const stats = renderStats(sheet);
  const saves = renderSaves(sheet);
  const skills = renderSkills(sheet);
  const weapons = renderWeapons(sheet);
  const coins = renderCoins(sheet);
  const spells = renderSpells(linkedData);
  const textBlocks = renderTextBlocks(sheet);

  return [
    `# ${name}`,
    '',
    ...rows.map(([label, value]) => `- ${label}: ${formatValue(value)}`),
    '',
    '## Характеристики',
    '',
    stats || '_Нет данных._',
    '',
    '## Спасброски',
    '',
    saves || '_Нет данных._',
    '',
    '## Навыки с владением',
    '',
    skills || '_Нет данных._',
    '',
    '## Оружие',
    '',
    weapons || '_Нет данных._',
    '',
    '## Деньги',
    '',
    coins || '_Нет данных._',
    '',
    '## Заклинания',
    '',
    spells || '_Нет данных._',
    '',
    '## Текстовые блоки LSS',
    '',
    textBlocks || '_Нет данных._',
    '',
    '## Файлы полной выгрузки',
    '',
    '- `character.raw.json` - оригинальный ответ API.',
    '- `character.parsed.json` - тот же ответ, но поле `data` распаковано из JSON-строки.',
    '- `character.flattened.txt` - плоский поисковый дамп всех полей.',
    '- `character.everything.json` - полный пакет: персонаж, распакованные данные, связанные API-ответы, метаданные экспорта.',
    '- `character.everything.md` - полный markdown для обсуждения без сокращения полей.',
    '- `linked-data/` - отдельные JSON-файлы по догруженным связанным данным.',
    '- `source.txt` - ссылка и время экспорта.',
    '',
  ].join('\n');
}

function renderEverythingMarkdown({ summary, completePackage, everythingFlatText }) {
  const linkedData = completePackage.linkedData || {};
  const objectIdCount = Array.isArray(linkedData.objectIds) ? linkedData.objectIds.length : 0;
  const linkedOverview = [
    `- JWT при экспорте: ${linkedData.hasJwt ? 'да' : 'нет'}`,
    `- Edition: ${linkedData.edition || ''}`,
    `- Найдено ObjectId-ссылок в данных: ${objectIdCount}`,
    `- Prepared spell IDs: ${(linkedData.spells?.preparedIds || []).join(', ') || 'нет'}`,
    `- Book spell IDs: ${(linkedData.spells?.bookIds || []).join(', ') || 'нет'}`,
  ].join('\n');

  return [
    summary.trimEnd(),
    '',
    '## Полный экспорт без сокращений',
    '',
    'Этот файл намеренно включает полный плоский дамп пакета. Точный JSON лежит рядом в `character.everything.json`.',
    '',
    linkedOverview,
    '',
    '## Все поля полного пакета',
    '',
    '```text',
    everythingFlatText.trimEnd(),
    '```',
    '',
  ].join('\n');
}

function parseCharacterSheet(character) {
  const data = character?.data;
  if (typeof data === 'string') {
    try {
      return JSON.parse(data);
    } catch {
      return { rawData: data };
    }
  }

  if (data && typeof data === 'object') {
    return data;
  }

  return character || {};
}

function parseJsonMaybe(value) {
  if (!value) {
    return null;
  }
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function buildImportantSnapshot({ meta, character, sheet, linkedData }) {
  return {
    meta,
    identity: {
      name: getValue(sheet, ['name']) || meta.name,
      playerName: getValue(sheet, ['info', 'playerName']),
      race: getValue(sheet, ['info', 'race']),
      class: getValue(sheet, ['info', 'charClass']),
      subclass: getValue(sheet, ['info', 'charSubclass']),
      level: getValue(sheet, ['info', 'level']),
      background: getValue(sheet, ['info', 'background']),
      alignment: getValue(sheet, ['info', 'alignment']),
      experience: getValue(sheet, ['info', 'experience']),
      age: getValue(sheet, ['subInfo', 'age']),
      height: getValue(sheet, ['subInfo', 'height']),
      weight: getValue(sheet, ['subInfo', 'weight']),
      eyes: getValue(sheet, ['subInfo', 'eyes']),
      skin: getValue(sheet, ['subInfo', 'skin']),
      hair: getValue(sheet, ['subInfo', 'hair']),
      avatar: sheet?.avatar || {},
    },
    combat: {
      armorClass: getValue(sheet, ['vitality', 'ac']),
      hpCurrent: getValue(sheet, ['vitality', 'hp-current']),
      hpMax: getValue(sheet, ['vitality', 'hp-max']),
      hpTemp: getValue(sheet, ['vitality', 'hp-temp']),
      hitDie: getValue(sheet, ['vitality', 'hit-die']),
      hitDiceCurrent: getValue(sheet, ['vitality', 'hp-dice-current']),
      speed: getValue(sheet, ['vitality', 'speed']),
      initiative: getValue(sheet, ['vitality', 'initiative']),
      darkvision: getValue(sheet, ['vitality', 'darkvision']),
      deathFails: sheet?.vitality?.deathFails,
      deathSuccesses: sheet?.vitality?.deathSuccesses,
      isDying: sheet?.vitality?.isDying,
      conditions: sheet?.conditions || [],
    },
    stats: normalizeNamedObjects(sheet?.stats),
    saves: normalizeNamedObjects(sheet?.saves),
    skills: normalizeNamedObjects(sheet?.skills),
    proficiencyBonus: sheet?.proficiency,
    spellcasting: {
      topLevelSettings: character?.spells || {},
      sheetSlots: sheet?.spells || {},
      pactSlots: sheet?.spellsPact || {},
      spellInfo: sheet?.spellsInfo || {},
      preparedIds: linkedData?.spells?.preparedIds || [],
      bookIds: linkedData?.spells?.bookIds || [],
      preparedResolved: extractSpellObjects(linkedData?.spells?.preparedFull?.data),
      bookResolved: extractSpellObjects(linkedData?.spells?.bookFull?.data),
      individualResolved: normalizeIndividualSpells(linkedData?.spells?.individual),
      customGrimoire: linkedData?.spells?.customGrimoire || null,
      availableByClasses: linkedData?.spells?.availableByClasses || null,
    },
    attacksAndWeapons: Array.isArray(sheet?.weaponsList) ? sheet.weaponsList : [],
    weapons: sheet?.weapons || {},
    equipmentText: proseMirrorToText(getValue(sheet, ['text', 'equipment', 'value', 'data'])),
    proficienciesText: proseMirrorToText(getValue(sheet, ['text', 'prof', 'value', 'data'])),
    featuresAndTraitsText: proseMirrorToText(getValue(sheet, ['text', 'traits', 'value', 'data'])),
    textBlocks: plainTextBlocks(sheet),
    coins: normalizeValueObject(sheet?.coins),
    resources: sheet?.resources || {},
    bonuses: {
      bonuses: sheet?.bonuses || [],
      bonusesSkills: sheet?.bonusesSkills || {},
      bonusesStats: sheet?.bonusesStats || {},
    },
    inventoryAndOtherRawBlocks: {
      attunementsList: sheet?.attunementsList || [],
      disabledBlocks: character?.disabledBlocks || {},
      rooms: character?.rooms || [],
      tags: character?.tags || [],
    },
    fullDataLocations: {
      fullCharacterObject: 'character',
      allLinkedApiResponses: 'linkedData',
    },
  };
}

function buildCompactSnapshot({ meta, sheet, linkedData, important }) {
  const identity = important.identity;
  const combat = important.combat;
  const spellNames = getCompactSpellCards(linkedData).map((spell) => spell.name).filter(Boolean);
  const preparedIds = linkedData?.spells?.preparedIds || [];

  return {
    name: identity.name || meta.name,
    concept: compactJoin([
      identity.race,
      identity.class,
      identity.subclass ? `(${identity.subclass})` : '',
      identity.level ? `${identity.level} ур.` : '',
    ]),
    basics: compactJoin([
      combat.armorClass !== undefined ? `КД ${combat.armorClass}` : '',
      combat.hpMax !== undefined ? `ХП ${combat.hpCurrent ?? '?'}/${combat.hpMax}` : '',
      combat.speed !== undefined ? `скорость ${combat.speed}` : '',
    ]),
    stats: compactStats(important.stats),
    saves: compactProficientNames(important.saves),
    skills: compactProficientNames(important.skills),
    weapons: compactWeapons(important.attacksAndWeapons),
    spells: spellNames,
    spellsWarning: spellNames.length ? '' : preparedIds.length ? `не догружены (${preparedIds.length})` : '',
    equipment: splitPlainLines(important.equipmentText),
    proficienciesAndLanguages: splitPlainLines(important.proficienciesText),
    features: compactFeatureList(important.featuresAndTraitsText, 10),
    coins: compactCoins(important.coins),
  };
}

function renderCompactMarkdown(compact) {
  const headerLines = [
    `# ${compact.name}`,
    '',
    bullet('Концепт', compact.concept),
    bullet('Бой', compact.basics),
    bullet('Характеристики', compact.stats),
    bullet('Спасброски', compact.saves),
    bullet('Навыки', compact.skills),
    bullet('Оружие', compact.weapons),
    bullet('Особенности', compact.features),
    bullet('Деньги', compact.coins),
  ].filter((line) => line !== null);

  return [
    headerLines.join('\n'),
    renderCompactSection('Прочие владения и языки', compact.proficienciesAndLanguages),
    renderCompactSection('Снаряжение', compact.equipment),
    renderCompactSpellsSection(compact),
  ].filter(Boolean).join('\n\n') + '\n';
}

function bullet(label, value) {
  const rendered = Array.isArray(value) ? value.filter(Boolean).join(', ') : value;
  if (!rendered) {
    return null;
  }
  return `- ${label}: ${rendered}`;
}

function renderCompactSection(title, lines) {
  const content = Array.isArray(lines) ? lines.filter(Boolean) : [];
  if (!content.length) {
    return '';
  }

  return [`## ${title}`, '', ...content.map((line) => `- ${line}`)].join('\n');
}

function renderCompactSpellsSection(compact) {
  if (compact.spells?.length) {
    return [
      '## Заклинания',
      '',
      ...compact.spells.map((name) => `- ${name}`),
    ].join('\n');
  }

  if (compact.spellsWarning) {
    return ['## Заклинания', '', compact.spellsWarning].join('\n');
  }

  return '';
}

function renderCompactSpell(spell) {
  const lines = [
    `### ${spell.name}`,
    compactJoin([
      spell.level,
      spell.castingTime ? `каст: ${spell.castingTime}` : '',
      spell.range ? `дистанция: ${spell.range}` : '',
      spell.duration ? `длительность: ${spell.duration}` : '',
      spell.components ? `компоненты: ${spell.components}` : '',
    ]),
    spell.damage ? `Урон: ${spell.damage}` : '',
    spell.save ? `Испытание: ${spell.save}` : '',
    spell.description,
  ].filter(Boolean);

  return lines.join('\n\n');
}

function compactJoin(values) {
  return values
    .map((value) => String(value || '').trim())
    .filter(Boolean)
    .join(' ');
}

function compactStats(stats = {}) {
  const labels = {
    str: 'СИЛ',
    dex: 'ЛОВ',
    con: 'ТЕЛ',
    int: 'ИНТ',
    wis: 'МДР',
    cha: 'ХАР',
  };

  return Object.entries(labels)
    .map(([key, label]) => {
      const score = stats[key]?.score;
      return score === undefined || score === '' ? '' : `${label} ${score}`;
    })
    .filter(Boolean)
    .join(', ');
}

function compactProficientNames(items = {}) {
  return Object.values(items)
    .filter((item) => item?.isProf)
    .map((item) => item.name)
    .filter(Boolean);
}

function compactWeapons(weapons = []) {
  if (!Array.isArray(weapons)) {
    return [];
  }

  return weapons
    .map((weapon) => getValue(weapon, ['name']))
    .filter(Boolean);
}

function compactCoins(coins = {}) {
  return ['pp', 'gp', 'ep', 'sp', 'cp']
    .map((key) => {
      const value = coins[key];
      return value ? `${value} ${key}` : '';
    })
    .filter(Boolean)
    .join(', ');
}

function compactTextList(text, limit) {
  return splitPlainLines(text)
    .filter((line) => line.length <= 90)
    .slice(0, limit);
}

function compactFeatureList(text, limit) {
  return splitPlainLines(text)
    .filter((line) => !/^требование:/i.test(line))
    .filter((line) => !/^действие(?:\s|$|-)/i.test(line))
    .filter((line) => !/^\d+[.)+]/.test(line))
    .filter((line) => !line.includes('http'))
    .map(compactFeatureName)
    .filter((line) => line.length <= 60)
    .slice(0, limit);
}

function compactFeatureName(line) {
  return line
    .split(':')[0]
    .split('.')[0]
    .replace(/\s+/g, ' ')
    .replace(/[.:;,\s]+$/g, '')
    .trim();
}

function splitPlainLines(text) {
  return [...new Set(String(text || '')
    .split(/\r?\n+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean))];
}

function getCompactSpellCards(linkedData) {
  const spells = linkedData?.spells;
  if (!spells) {
    return [];
  }

  const spellMap = new Map();
  const directResolved = [
    ...extractSpellObjects(spells.preparedFull?.data),
    ...extractSpellObjects(spells.bookFull?.data),
    ...Object.values(spells.individual || {}).flatMap((result) => extractSpellObjects(result?.data)),
  ];
  const resolved = [
    ...directResolved,
    ...extractSpellObjects(spells.customGrimoire?.data),
    ...extractSpellObjects(spells.availableByClasses?.data),
  ];

  for (const spell of resolved) {
    if (spell?._id && !spellMap.has(spell._id)) {
      spellMap.set(spell._id, spell);
    }
  }

  const orderedIds = uniqueStrings([
    ...(spells.preparedIds || []),
    ...(spells.bookIds || []),
  ]);
  const orderedSpells = orderedIds.map((id) => spellMap.get(id)).filter(Boolean);
  const fallbackSpells = orderedIds.length ? [] : directResolved;

  return [...new Map([...orderedSpells, ...fallbackSpells].map((spell) => [spell._id || spellName(spell), spell])).values()]
    .map(compactSpellCard)
    .filter((spell) => spell.name);
}

function spellName(spell) {
  const direct = getValue(spell, ['name']);
  if (typeof direct === 'string') {
    return direct.trim();
  }

  const label = getValue(spell, ['data', 'name']) || getValue(spell, ['system', 'name']);
  return typeof label === 'string' ? label.trim() : '';
}

function compactSpellCard(spell) {
  const system = spell?.system || {};
  return {
    id: spell?._id || '',
    name: spellName(spell),
    level: formatSpellLevel(system.level),
    castingTime: formatActivation(system.activation),
    range: formatRange(system.range),
    duration: formatDuration(system.duration, system.components),
    components: formatComponents(system.components, system.materials),
    damage: formatDamage(system.damage),
    save: formatSave(system.save),
    description: cleanSpellDescription(system.description?.value || spell?.description || ''),
  };
}

function formatSpellLevel(level) {
  if (level === undefined || level === null || level === '') {
    return '';
  }
  const number = Number(level);
  return number === 0 ? 'заговор' : `${number} круг`;
}

function formatActivation(activation = {}) {
  if (!activation || typeof activation !== 'object') {
    return '';
  }

  const type = translateUnit(activation.type);
  const cost = activation.cost && activation.cost !== 1 ? `${activation.cost} ` : '';
  const base = `${cost}${type}`.trim();
  return activation.condition ? `${base}; ${activation.condition}` : base;
}

function formatRange(range = {}) {
  if (!range || typeof range !== 'object') {
    return '';
  }
  if (range.units === 'self') {
    return 'на себя';
  }
  if (range.units === 'touch') {
    return 'касание';
  }
  if (range.value === null || range.value === undefined || range.value === '') {
    return translateUnit(range.units);
  }
  return `${range.value} ${translateUnit(range.units)}`.trim();
}

function formatDuration(duration = {}, components = {}) {
  if (!duration || typeof duration !== 'object') {
    return '';
  }
  const concentration = components?.concentration ? 'конц., ' : '';
  if (duration.units === 'inst') {
    return `${concentration}мгновенно`;
  }
  if (!duration.value) {
    return `${concentration}${translateUnit(duration.units)}`.trim();
  }
  return `${concentration}${duration.value} ${translateUnit(duration.units)}`.trim();
}

function formatComponents(components = {}, materials = {}) {
  if (!components || typeof components !== 'object') {
    return '';
  }
  const parts = [];
  if (components.vocal) parts.push('В');
  if (components.somatic) parts.push('С');
  if (components.material) parts.push('М');
  if (components.ritual) parts.push('ритуал');
  const material = materials?.value ? ` (${htmlToPlainText(materials.value)})` : '';
  return `${parts.join(', ')}${material}`;
}

function formatDamage(damage = {}) {
  if (!damage?.parts?.length) {
    return '';
  }
  return damage.parts
    .map((part) => Array.isArray(part) ? part.filter(Boolean).join(' ') : String(part))
    .join(', ');
}

function formatSave(save = {}) {
  if (!save?.ability) {
    return '';
  }
  return save.ability;
}

function cleanSpellDescription(value) {
  return htmlToPlainText(value)
    .replace(/\[\[\/r\s*([^\]]+)\]\]/g, '$1')
    .replace(/\[\[\/save[^\]]*ability=([a-z]+)[^\]]*\]\]/gi, 'испытание $1')
    .replace(/@Compendium\[[^\]]+\]\{([^}]+)\}/g, '$1')
    .replace(/&Reference\[[^\]]+\]\{([^}]+)\}/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function htmlToPlainText(value) {
  return String(value || '')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li>/gi, '\n- ')
    .replace(/<\/li>/gi, '')
    .replace(/<\/?(ul|ol)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .trim();
}

function translateUnit(value) {
  const map = {
    action: 'действие',
    bonus: 'бонусное действие',
    reaction: 'реакция',
    minute: 'минута',
    hour: 'час',
    day: 'день',
    round: 'раунд',
    turn: 'ход',
    inst: 'мгновенно',
    perm: 'постоянно',
    spec: 'особая',
    self: 'на себя',
    touch: 'касание',
    ft: 'фт.',
    mi: 'миля',
    any: 'любая',
    creature: 'существо',
  };
  return map[value] || value || '';
}

function normalizeNamedObjects(value) {
  if (!value || typeof value !== 'object') {
    return {};
  }

  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeValueObject(item)]));
}

function normalizeValueObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }

  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    item && typeof item === 'object' && 'value' in item ? item.value : item,
  ]));
}

function normalizeIndividualSpells(value = {}) {
  return Object.fromEntries(Object.entries(value).map(([id, result]) => [
    id,
    result?.ok ? result.data : result,
  ]));
}

function plainTextBlocks(sheet) {
  const text = sheet?.text;
  if (!text || typeof text !== 'object') {
    return {};
  }

  return Object.fromEntries(Object.entries(text).map(([key, block]) => [
    key,
    proseMirrorToText(getValue(block, ['value', 'data']) || getValue(block, ['value'])),
  ]));
}

function getCharacterEdition(character, sheet) {
  return String(character?.spells?.edition || character?.edition || sheet?.edition || '2024') || '2024';
}

function uniqueStrings(values) {
  if (!Array.isArray(values)) {
    return [];
  }
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))];
}

function getSpellClasses(sheet) {
  const classes = [
    getValue(sheet, ['info', 'charClass', 'id']),
    ...(sheet?.spellsInfo?.available?.classes || []),
  ];
  return uniqueStrings(classes);
}

function collectObjectIdPaths(value, prefix = '$', output = []) {
  if (typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value)) {
    output.push({ path: prefix, id: value });
    return output;
  }

  if (!value || typeof value !== 'object') {
    return output;
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => collectObjectIdPaths(item, `${prefix}[${index}]`, output));
    return output;
  }

  Object.entries(value).forEach(([key, item]) => collectObjectIdPaths(item, `${prefix}.${key}`, output));
  return output;
}

function renderObjectIds(objectIds = []) {
  if (!objectIds.length) {
    return '';
  }
  return objectIds.map((item) => `${item.path}: ${item.id}`).join('\n') + '\n';
}

function formatHp(sheet) {
  const current = getValue(sheet, ['vitality', 'hp-current']);
  const max = getValue(sheet, ['vitality', 'hp-max']);
  const temp = getValue(sheet, ['vitality', 'hp-temp']);
  if (current === undefined && max === undefined && temp === undefined) {
    return '';
  }

  const base = `${current ?? '?'} / ${max ?? '?'}`;
  return temp ? `${base} (+${temp} врем.)` : base;
}

function renderStats(sheet) {
  const stats = sheet?.stats;
  if (!stats || typeof stats !== 'object') {
    return '';
  }

  const labels = {
    str: 'СИЛ',
    dex: 'ЛОВ',
    con: 'ТЕЛ',
    int: 'ИНТ',
    wis: 'МДР',
    cha: 'ХАР',
  };

  return Object.entries(labels)
    .map(([key, label]) => {
      const stat = stats[key];
      if (!stat) {
        return '';
      }
      const score = stat.score ?? '';
      const modifier = signed(stat.modifier);
      const check = stat.check === undefined ? '' : `, проверка ${signed(stat.check)}`;
      return `- ${label}: ${score} (${modifier}${check})`;
    })
    .filter(Boolean)
    .join('\n');
}

function renderSaves(sheet) {
  const saves = sheet?.saves;
  if (!saves || typeof saves !== 'object') {
    return '';
  }

  return Object.values(saves)
    .filter((save) => save?.isProf)
    .map((save) => `- ${save.name}`)
    .join('\n');
}

function renderSkills(sheet) {
  const skills = sheet?.skills;
  if (!skills || typeof skills !== 'object') {
    return '';
  }

  return Object.values(skills)
    .filter((skill) => skill?.isProf)
    .map((skill) => `- ${skill.name}${skill.baseStat ? ` (${skill.baseStat})` : ''}`)
    .join('\n');
}

function renderWeapons(sheet) {
  const weapons = sheet?.weaponsList;
  if (!Array.isArray(weapons)) {
    return '';
  }

  return weapons
    .filter((weapon) => getValue(weapon, ['name']))
    .map((weapon) => {
      const name = getValue(weapon, ['name']);
      const mod = getValue(weapon, ['mod']);
      const dmg = getValue(weapon, ['dmg']);
      return `- ${name}${mod ? `, атака ${mod}` : ''}${dmg ? `, урон ${dmg}` : ''}`;
    })
    .join('\n');
}

function renderCoins(sheet) {
  const coins = sheet?.coins;
  if (!coins || typeof coins !== 'object') {
    return '';
  }

  return ['pp', 'gp', 'ep', 'sp', 'cp', 'total']
    .map((key) => {
      const value = getValue(coins, [key]);
      return value === undefined || value === '' ? '' : `- ${key}: ${value}`;
    })
    .filter(Boolean)
    .join('\n');
}

function renderSpells(linkedData) {
  const spells = linkedData?.spells;
  if (!spells) {
    return '';
  }

  const sections = [];
  const preparedIds = spells.preparedIds || [];
  const bookIds = spells.bookIds || [];

  if (preparedIds.length) {
    sections.push(`### Prepared IDs\n\n${preparedIds.map((id) => `- ${id}`).join('\n')}`);
  }

  const preparedFull = extractSpellObjects(spells.preparedFull?.data);
  if (preparedFull.length) {
    sections.push(`### Prepared Full\n\n${preparedFull.map(renderSpellLine).join('\n')}`);
  }

  if (bookIds.length) {
    sections.push(`### Book IDs\n\n${bookIds.map((id) => `- ${id}`).join('\n')}`);
  }

  const bookFull = extractSpellObjects(spells.bookFull?.data);
  if (bookFull.length) {
    sections.push(`### Book Full\n\n${bookFull.map(renderSpellLine).join('\n')}`);
  }

  const individual = Object.entries(spells.individual || {})
    .map(([id, result]) => {
      if (!result?.ok) {
        return `- ${id}: не удалось догрузить`;
      }
      return renderSpellLine(result.data, id);
    });
  if (individual.length) {
    sections.push(`### Individual Spell API\n\n${individual.join('\n')}`);
  }

  if (spells.customGrimoire?.ok) {
    const customSpells = extractSpellObjects(spells.customGrimoire.data);
    sections.push(`### Custom Grimoire\n\n- Загружено объектов: ${customSpells.length}`);
  }

  if (!linkedData.hasJwt) {
    sections.push('_Связанные данные не догружены: нет JWT. Запусти `export-lss-characters-with-browser-login.bat`._');
  }

  return sections.join('\n\n');
}

function extractSpellObjects(value, output = []) {
  if (!value) {
    return output;
  }

  if (Array.isArray(value)) {
    value.forEach((item) => extractSpellObjects(item, output));
    return output;
  }

  if (typeof value !== 'object') {
    return output;
  }

  if (value._id || value.name || value.system?.level !== undefined || value.system?.description) {
    output.push(value);
    return output;
  }

  Object.values(value).forEach((item) => extractSpellObjects(item, output));
  return output;
}

function renderSpellLine(spell, fallbackId = '') {
  const id = spell?._id || fallbackId;
  const name = getValue(spell, ['name']) || spell?.name || id;
  const level = getValue(spell, ['system', 'level']);
  const school = getValue(spell, ['system', 'school']);
  const castingTime = getValue(spell, ['system', 'activation', 'cost'])
    ? `${getValue(spell, ['system', 'activation', 'cost'])} ${getValue(spell, ['system', 'activation', 'type']) || ''}`.trim()
    : getValue(spell, ['activation']);
  const range = getValue(spell, ['system', 'range', 'value'])
    ? `${getValue(spell, ['system', 'range', 'value'])} ${getValue(spell, ['system', 'range', 'units']) || ''}`.trim()
    : getValue(spell, ['range']);

  const parts = [
    id ? `id ${id}` : '',
    level !== undefined && level !== '' ? `ур. ${level}` : '',
    school ? `школа ${school}` : '',
    castingTime ? `каст ${castingTime}` : '',
    range ? `дист. ${range}` : '',
  ].filter(Boolean);

  return `- ${name}${parts.length ? ` (${parts.join(', ')})` : ''}`;
}

function renderTextBlocks(sheet) {
  const text = sheet?.text;
  if (!text || typeof text !== 'object') {
    return '';
  }

  return Object.entries(text)
    .map(([key, block]) => {
      const content = proseMirrorToText(getValue(block, ['value', 'data']) || getValue(block, ['value']));
      if (!content) {
        return '';
      }
      return `### ${key}\n\n${content}`;
    })
    .filter(Boolean)
    .join('\n\n');
}

function proseMirrorToText(value) {
  if (!value) {
    return '';
  }
  if (typeof value === 'string') {
    return value.trim();
  }
  if (Array.isArray(value)) {
    return value.map(proseMirrorToText).filter(Boolean).join('\n');
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (value.type === 'doc' && Array.isArray(value.content)) {
    return value.content.map(proseMirrorToText).filter(Boolean).join('\n\n');
  }
  if (value.type === 'paragraph') {
    return Array.isArray(value.content)
      ? value.content.map(proseMirrorToText).join('').trim()
      : '';
  }
  if (value.type === 'text') {
    return value.text || '';
  }
  if (Array.isArray(value.content)) {
    return value.content.map(proseMirrorToText).filter(Boolean).join('\n');
  }
  return '';
}

function signed(value) {
  if (value === undefined || value === null || value === '') {
    return '';
  }
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return String(value);
  }
  return number >= 0 ? `+${number}` : String(number);
}

function getValue(root, parts) {
  let current = root;
  for (const part of parts) {
    if (current == null || typeof current !== 'object') {
      return undefined;
    }
    current = current[part];
  }

  if (current && typeof current === 'object' && 'value' in current) {
    return current.value;
  }

  return current;
}

function flatten(value, prefix = '$', output = []) {
  if (value == null || typeof value !== 'object') {
    output.push(`${prefix}: ${formatValue(value)}`);
    return output;
  }

  if (Array.isArray(value)) {
    if (!value.length) {
      output.push(`${prefix}: []`);
      return output;
    }

    value.forEach((item, index) => flatten(item, `${prefix}[${index}]`, output));
    return output;
  }

  const entries = Object.entries(value);
  if (!entries.length) {
    output.push(`${prefix}: {}`);
    return output;
  }

  entries
    .sort(([left], [right]) => left.localeCompare(right))
    .forEach(([key, item]) => flatten(item, `${prefix}.${key}`, output));

  return output;
}

function formatValue(value) {
  if (typeof value === 'string') {
    return value.replace(/\r?\n/g, '\\n');
  }
  return JSON.stringify(value);
}

function cleanName(value) {
  return String(value || '').trim();
}

function safeFileName(value) {
  const safe = cleanName(value)
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return safe || 'unnamed';
}

function readSecret(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;

    if (!stdin.isTTY || !stdout.isTTY || !stdin.setRawMode) {
      stdout.write(prompt);
      stdin.once('data', (data) => resolve(String(data).trim()));
      return;
    }

    let value = '';
    const wasRaw = stdin.isRaw;

    function cleanup() {
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stdin.off('data', onData);
      stdout.write('\n');
    }

    function onData(buffer) {
      const text = buffer.toString('utf8');

      for (const char of text) {
        if (char === '\u0003') {
          cleanup();
          reject(new Error('Cancelled.'));
          return;
        }

        if (char === '\r' || char === '\n') {
          cleanup();
          resolve(value);
          return;
        }

        if (char === '\u0008' || char === '\u007f') {
          value = value.slice(0, -1);
          continue;
        }

        value += char;
      }
    }

    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}
