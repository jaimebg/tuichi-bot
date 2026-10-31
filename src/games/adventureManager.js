import { log } from '../logger.js';
import { clampResponseLength } from '../utils/text.js';
import { extractJson } from '../utils/json.js';
import { retryUntil } from '../utils/retry.js';

// A chat message is capped at 500 characters; leave room for the "⚔️ AVENTURA: " prefix.
const MAX_STORY_CHARS = 450;
const MAX_OPTION_CHARS = 120;
const MAX_OPTIONS = 4;
const FALLBACK_ENDING = 'La aventura terminó abruptamente.';

/** Parse a scene reply: {"story": "...", "options": [...]}. Returns null if unusable. */
function parseScene(text) {
    const data = extractJson(text);
    if (!data || typeof data.story !== 'string' || !data.story.trim()) return null;
    const options = Array.isArray(data.options)
        ? data.options.filter(o => typeof o === 'string' && o.trim())
        : [];
    if (options.length < 2) return null;
    return {
        story: clampResponseLength(data.story, MAX_STORY_CHARS),
        options: options.slice(0, MAX_OPTIONS).map(o => clampResponseLength(o, MAX_OPTION_CHARS))
    };
}

/** Parse an epilogue: {"ending": "..."} or plain prose. Returns null if unusable. */
function parseEnding(text) {
    const data = extractJson(text);
    if (data && typeof data.ending === 'string' && data.ending.trim()) {
        return clampResponseLength(data.ending, MAX_STORY_CHARS);
    }
    // Prose without braces is a usable epilogue; a JSON-looking reply without "ending" is not.
    if (!data && typeof text === 'string' && text.trim() && !text.includes('{')) {
        return clampResponseLength(text, MAX_STORY_CHARS);
    }
    return null;
}

export class AdventureManager {
    /**
     * @param {object} groqConfig
     * @param {string} lore
     * @param {{ maxRounds?: number, retry?: object }} [opts]
     *   maxRounds: rounds with options before the epilogue.
     *   retry: overrides for retryUntil (maxWaitMs, baseDelayMs, maxDelayMs, slowAfterMs).
     */
    constructor(groqConfig, lore = '', { maxRounds = 4, retry = {} } = {}) {
        this.groqConfig = groqConfig;
        this.lore = lore;
        this.maxRounds = maxRounds;
        this.retry = retry;
        this.activeAdventure = null;
        this.votingTimer = null;
        this.generating = false;
        // Bumped on cancel so in-flight generations know their result is stale.
        this.epoch = 0;
    }

    /** Ask the AI until `parse` accepts a reply, or give up (null) after the retry window. */
    async _generate(chatMessages, fetchGroqResponse, parse, label, onSlow) {
        const epoch = this.epoch;
        return retryUntil(async () => parse(await fetchGroqResponse(chatMessages)), {
            ...this.retry,
            onSlow,
            label,
            isCancelled: () => this.epoch !== epoch
        });
    }

    _systemMessage(intro, theme) {
        return {
            role: "system",
            content: `${intro}
Tema: ${theme}.

LORE DEL MUNDO:
${this.lore}`
        };
    }

    /**
     * Start a new adventure
     * @param {string} theme - The adventure theme
     * @param {Function} fetchGroqResponse - Function to call Groq API
     * @param {{ onSlow?: Function }} [opts] - onSlow fires once if the AI is slow to answer
     * @returns {Promise<object|null>} - The initial adventure state
     */
    async startAdventure(theme, fetchGroqResponse, { onSlow } = {}) {
        if (this.isBusy()) {
            return null; // Adventure already active or being generated
        }

        const prompt = `Inicia una aventura de rol con el tema: ${theme}.

Cuenta la escena inicial en 2-3 frases que presenten el conflicto, el tono y algún detalle sensorial o gracioso.
La narrativa debe avanzar (no solo presentar opciones) y dejar claro por qué la situación importa.
Después de la narración, plantea exactamente 3 opciones de acción distintas con verbos y una pista de su consecuencia.
Máximo 600 caracteres en total, en español con humor sarcástico ligero.

Responde en JSON: {"story": "Situación inicial", "options": ["Opción 1", "Opción 2", "Opción 3"]}`;

        const chatMessages = [
            this._systemMessage(`Eres un narrador de aventuras de rol interactivo. Creas historias divertidas y sarcásticas.
Genera narrativa original y emocionante.`, theme),
            { role: "user", content: prompt }
        ];

        const epoch = this.epoch;
        this.generating = true;
        let scene;
        try {
            scene = await this._generate(chatMessages, fetchGroqResponse, parseScene, 'Adventure start', onSlow);
        } finally {
            if (this.epoch === epoch) this.generating = false;
        }
        if (!scene || this.epoch !== epoch) {
            return null;
        }

        this.activeAdventure = {
            theme,
            story: scene.story,
            options: scene.options,
            round: 1,
            phase: 'voting',
            votes: new Map(),
            voters: new Set(),
            previousChoices: [],
            storySegments: [scene.story]
        };
        this._resetVotes();

        log("debug", `Adventure started: "${theme}"`);

        return {
            story: this.activeAdventure.story,
            options: this.activeAdventure.options,
            round: this.activeAdventure.round
        };
    }

    _resetVotes() {
        this.activeAdventure.votes = new Map();
        this.activeAdventure.voters = new Set();
        for (let i = 0; i < this.activeAdventure.options.length; i++) {
            this.activeAdventure.votes.set(i + 1, 0);
        }
    }

    /**
     * Record a vote for an option. Only accepted while a round is open for voting:
     * once the vote closes and the next scene is being written, the result is final.
     */
    recordVote(userKey, optionIndex) {
        if (!this.activeAdventure || this.activeAdventure.phase !== 'voting') {
            return false;
        }

        const numericIndex = parseInt(optionIndex, 10);
        if (isNaN(numericIndex) || numericIndex < 1 || numericIndex > this.activeAdventure.options.length) {
            return false;
        }

        if (this.activeAdventure.voters.has(userKey)) {
            return false; // User already voted this round
        }

        this.activeAdventure.voters.add(userKey);
        this.activeAdventure.votes.set(numericIndex, (this.activeAdventure.votes.get(numericIndex) || 0) + 1);

        return true;
    }

    /**
     * Get the winning option
     */
    getWinningOption() {
        if (!this.activeAdventure) {
            return null;
        }

        let maxVotes = 0;
        let winner = 1;

        for (let i = 1; i <= this.activeAdventure.options.length; i++) {
            const votes = this.activeAdventure.votes.get(i) || 0;
            if (votes > maxVotes) {
                maxVotes = votes;
                winner = i;
            }
        }

        return {
            option: winner,
            text: this.activeAdventure.options[winner - 1],
            votes: this.activeAdventure.votes.get(winner) || 0
        };
    }

    /**
     * Continue adventure based on chosen option. Retries until the AI gives a usable
     * scene; the round and choice history only change once it does, so a failure
     * leaves the adventure exactly where the vote closed it.
     */
    async continueAdventure(chosenOption, fetchGroqResponse, { onSlow } = {}) {
        const adventure = this.activeAdventure;
        if (!adventure) {
            return null;
        }

        const nextRound = adventure.round + 1;
        const choices = [...adventure.previousChoices, chosenOption];

        if (nextRound > this.maxRounds) {
            adventure.previousChoices = choices;
            adventure.round = nextRound;
            return await this.endAdventure(chosenOption, 'end', fetchGroqResponse, { onSlow });
        }

        const contextWindow = adventure.storySegments.slice(-3).join(' ') || "La aventura acaba de comenzar.";
        const choicesSummary = choices.map((choice, index) => `${index + 1}. ${choice}`).join(' | ');

        const prompt = `Continúa la aventura de rol.
Contexto reciente: ${contextWindow}
Elecciones acumuladas: ${choicesSummary}
Acción actual de la comunidad: ${chosenOption}

Escribe 2-3 frases en español que narren claramente la consecuencia inmediata, cómo cambia la situación y añade un giro o problema fresco con humor sarcástico ligero. Debe sentirse como un paso narrativo real, no un resumen.
Cierra con exactamente 3 nuevas opciones distintas, cada una con verbo y una pista de lo que provocará.
Máximo 550 caracteres en total.

Responde en JSON: {"story": "Continuación", "options": ["Opción 1", "Opción 2", "Opción 3"]}`;

        const chatMessages = [
            this._systemMessage('Eres un narrador de aventuras de rol. Creas historias divertidas con giros sarcásticos.', adventure.theme),
            { role: "user", content: prompt }
        ];

        adventure.phase = 'generating';
        const scene = await this._generate(chatMessages, fetchGroqResponse, parseScene, `Adventure round ${nextRound}`, onSlow);
        if (this.activeAdventure !== adventure) {
            return null; // Cancelled while generating
        }
        adventure.phase = 'voting';
        if (!scene) {
            return null;
        }

        adventure.previousChoices = choices;
        adventure.round = nextRound;
        adventure.story = scene.story;
        adventure.options = scene.options;
        adventure.storySegments.push(scene.story);
        this._resetVotes();

        return {
            story: adventure.story,
            options: adventure.options,
            round: adventure.round
        };
    }

    /**
     * End adventure with epilogue. Retries like the scenes; if the narrator never
     * answers, the adventure still ends, with a canned line.
     */
    async endAdventure(lastChoice, reason, fetchGroqResponse, { onSlow } = {}) {
        const adventure = this.activeAdventure;
        if (!adventure) {
            return null;
        }

        const storySoFar = adventure.storySegments.length
            ? adventure.storySegments.join(' ')
            : (adventure.story || "La aventura fue breve pero intensa.");

        const choicesSummary = adventure.previousChoices.length
            ? adventure.previousChoices.map((choice, index) => `${index + 1}. ${choice}`).join(' | ')
            : "La comunidad no tomó decisiones destacables.";

        const prompt = `Conclusión de aventura de rol.
Historia completa: ${storySoFar}
Decisiones tomadas: ${choicesSummary}
Última acción destacada: ${lastChoice}

Redacta un epílogo de 3-4 frases (máx 500 caracteres), en español, que conecte las decisiones con un desenlace memorable. Incluye consecuencias claras, un toque sarcástico y una línea final que deje sensación de cierre o gancho futuro.

Responde en JSON: {"ending": "Epílogo"}`;

        const chatMessages = [
            this._systemMessage('Eres un narrador de aventuras. Cierras la aventura de forma sarcástica y memorable.', adventure.theme),
            { role: "user", content: prompt }
        ];

        adventure.phase = 'generating';
        const ending = await this._generate(chatMessages, fetchGroqResponse, parseEnding, 'Adventure ending', onSlow);
        if (this.activeAdventure !== adventure) {
            return null; // Cancelled while generating
        }
        if (!ending) {
            log("warn", "Adventure ending never arrived; using the canned epilogue");
        }

        const result = {
            ending: ending || FALLBACK_ENDING,
            reason,
            round: adventure.round,
            totalChoices: adventure.previousChoices.length
        };

        this.activeAdventure = null;

        return result;
    }

    /**
     * Check if adventure is active
     */
    isActive() {
        return this.activeAdventure !== null;
    }

    /** True while an adventure is running or its opening scene is being generated. */
    isBusy() {
        return this.activeAdventure !== null || this.generating;
    }

    /**
     * Get adventure status
     */
    getStatus() {
        if (!this.activeAdventure) {
            return null;
        }

        return {
            round: this.activeAdventure.round,
            story: this.activeAdventure.story,
            options: this.activeAdventure.options,
            difficulty: this.activeAdventure.difficulty,
            voters: this.activeAdventure.voters.size,
            theme: this.activeAdventure.theme,
            history: [...this.activeAdventure.storySegments]
        };
    }

    /**
     * Schedule the end of the current voting round. Cancelling the adventure clears it,
     * so a stale timer can never close a later adventure's vote.
     */
    scheduleVotingEnd(durationMs, callback) {
        if (this.votingTimer) {
            clearTimeout(this.votingTimer);
        }
        this.votingTimer = setTimeout(() => {
            this.votingTimer = null;
            callback();
        }, durationMs);
    }

    /**
     * Cancel active adventure
     */
    cancelAdventure() {
        if (this.votingTimer) {
            clearTimeout(this.votingTimer);
            this.votingTimer = null;
        }
        this.epoch++;
        this.generating = false;
        this.activeAdventure = null;
        log("debug", "Adventure cancelled");
    }
}
