const PROBABILITY_BITS = 11
const PROBABILITY_INITIAL = 1 << (PROBABILITY_BITS - 1)
const MOVE_BITS = 5
const TOP_VALUE = 2 ** 24
const BITS_PER_BYTE = 8
const BYTE_RANGE = 1 << BITS_PER_BYTE
const STATES = 12
const POSITION_STATES_MAX = 16
const LITERAL_STATES_BASE = 0x300
const LITERAL_STATES_LOW_LIMIT = 7
const LITERAL_STATES_MATCH_BIT = 0x100
const MATCH_BYTE_TOP_BIT = 7
const MATCH_BIT_SHIFT = 8
const MATCH_MIN_LENGTH = 2
const LENGTH_LOW_BITS = 3
const LENGTH_MID_BITS = 3
const LENGTH_HIGH_BITS = 8
const LENGTH_LOW_SYMBOLS = 1 << LENGTH_LOW_BITS
const LENGTH_MID_SYMBOLS = 1 << LENGTH_MID_BITS
const LENGTH_STATES = 4
const POSITION_SLOT_BITS = 6
const POSITION_SLOT_END_MODELLED = 14
const FULL_DISTANCES = 128
const ALIGN_BITS = 4
const LC_LP_PB_DIVISORS = { lc: 9, pb: 45 }
const PROPERTIES_BYTES = 5
const END_MARKER_DISTANCE = 0xffffffff

function probabilities(count) {
    return new Uint16Array(count).fill(PROBABILITY_INITIAL)
}

class RangeDecoder {
    constructor(input) {
        if (input[0] !== 0) throw new Error('The LZMA stream does not start with a zero byte')
        this.input = input
        this.position = 1
        this.range = 0xffffffff
        this.code = 0
        for (let index = 0; index < 4; index += 1) this.code = this.code * BYTE_RANGE + this.nextByte()
    }

    nextByte() {
        if (this.position >= this.input.length) throw new Error('The LZMA stream ends unexpectedly')
        return this.input[this.position++]
    }

    normalize() {
        if (this.range < TOP_VALUE) {
            this.range *= BYTE_RANGE
            this.code = this.code * BYTE_RANGE + this.nextByte()
        }
    }

    bit(models, index) {
        const model = models[index]
        const bound = Math.floor(this.range / (1 << PROBABILITY_BITS)) * model
        let bit
        if (this.code < bound) {
            this.range = bound
            models[index] = model + (((1 << PROBABILITY_BITS) - model) >> MOVE_BITS)
            bit = 0
        } else {
            this.range -= bound
            this.code -= bound
            models[index] = model - (model >> MOVE_BITS)
            bit = 1
        }
        this.normalize()
        return bit
    }

    direct(count) {
        let result = 0
        for (let index = 0; index < count; index += 1) {
            this.range = Math.floor(this.range / 2)
            const bit = this.code >= this.range ? 1 : 0
            if (bit === 1) this.code -= this.range
            this.normalize()
            result = result * 2 + bit
        }
        return result
    }

    tree(models, offset, bits) {
        let symbol = 1
        for (let index = 0; index < bits; index += 1) symbol = symbol * 2 + this.bit(models, offset + symbol)
        return symbol - (1 << bits)
    }

    reverseTree(models, offset, bits) {
        let symbol = 1
        let result = 0
        for (let index = 0; index < bits; index += 1) {
            const bit = this.bit(models, offset + symbol)
            symbol = symbol * 2 + bit
            result += bit * 2 ** index
        }
        return result
    }
}

class LengthDecoder {
    constructor() {
        this.choice = probabilities(2)
        this.low = probabilities(POSITION_STATES_MAX * LENGTH_LOW_SYMBOLS)
        this.mid = probabilities(POSITION_STATES_MAX * LENGTH_MID_SYMBOLS)
        this.high = probabilities(1 << LENGTH_HIGH_BITS)
    }

    decode(range, positionState) {
        if (range.bit(this.choice, 0) === 0)
            return range.tree(this.low, positionState * LENGTH_LOW_SYMBOLS, LENGTH_LOW_BITS)
        if (range.bit(this.choice, 1) === 0)
            return LENGTH_LOW_SYMBOLS + range.tree(this.mid, positionState * LENGTH_MID_SYMBOLS, LENGTH_MID_BITS)
        return LENGTH_LOW_SYMBOLS + LENGTH_MID_SYMBOLS + range.tree(this.high, 0, LENGTH_HIGH_BITS)
    }
}

function nextStateAfterLiteral(state) {
    if (state < 4) return 0
    return state < 10 ? state - 3 : state - 6
}

class LzmaModel {
    constructor(properties) {
        const packed = properties[0]
        this.lc = packed % LC_LP_PB_DIVISORS.lc
        this.lp = Math.floor(packed / LC_LP_PB_DIVISORS.lc) % 5
        this.pb = Math.floor(packed / LC_LP_PB_DIVISORS.pb)
        this.literal = probabilities(LITERAL_STATES_BASE << (this.lc + this.lp))
        this.isMatch = probabilities(STATES * POSITION_STATES_MAX)
        this.isRep = probabilities(STATES)
        this.isRepG0 = probabilities(STATES)
        this.isRepG1 = probabilities(STATES)
        this.isRepG2 = probabilities(STATES)
        this.isRep0Long = probabilities(STATES * POSITION_STATES_MAX)
        this.positionSlot = probabilities(LENGTH_STATES << POSITION_SLOT_BITS)
        this.positionModelled = probabilities(1 + FULL_DISTANCES - POSITION_SLOT_END_MODELLED)
        this.align = probabilities(1 << ALIGN_BITS)
        this.length = new LengthDecoder()
        this.repeatLength = new LengthDecoder()
    }

    decodeLiteral(range, output, position, state, rep0) {
        const previous = position > 0 ? output[position - 1] : 0
        const literalState = ((position & ((1 << this.lp) - 1)) << this.lc) + (previous >> (BITS_PER_BYTE - this.lc))
        const base = LITERAL_STATES_BASE * literalState
        let symbol = 1
        if (state >= LITERAL_STATES_LOW_LIMIT) {
            let matchByte = output[position - rep0 - 1]
            while (symbol < LITERAL_STATES_MATCH_BIT) {
                const matchBit = (matchByte >> MATCH_BYTE_TOP_BIT) & 1
                matchByte <<= 1
                const bit = range.bit(this.literal, base + ((1 + matchBit) << MATCH_BIT_SHIFT) + symbol)
                symbol = (symbol << 1) | bit
                if (matchBit !== bit) break
            }
        }
        while (symbol < LITERAL_STATES_MATCH_BIT) symbol = (symbol << 1) | range.bit(this.literal, base + symbol)
        return symbol - LITERAL_STATES_MATCH_BIT
    }

    decodeDistance(range, length) {
        const slot = range.tree(
            this.positionSlot,
            Math.min(length, LENGTH_STATES - 1) << POSITION_SLOT_BITS,
            POSITION_SLOT_BITS,
        )
        if (slot < 4) return slot
        const directBits = (slot >> 1) - 1
        let distance = (2 | (slot & 1)) * 2 ** directBits
        if (slot < POSITION_SLOT_END_MODELLED)
            return distance + range.reverseTree(this.positionModelled, distance - slot, directBits)
        distance += range.direct(directBits - ALIGN_BITS) * (1 << ALIGN_BITS)
        return distance + range.reverseTree(this.align, 0, ALIGN_BITS)
    }
}

/**
 * Decodes a raw LZMA stream, the coder `030101` of a 7z archive.
 *
 * @param {Uint8Array} input The compressed bytes without any container header.
 * @param {Uint8Array} properties The five coder properties: the `lc/lp/pb` byte and the dictionary size.
 * @param {number} outputSize Size of the decoded data in bytes.
 * @returns {Buffer} The decoded data.
 * @throws {Error} When the stream is damaged or ends before `outputSize` bytes are decoded.
 */
export function lzmaDecode(input, properties, outputSize) {
    if (properties.length < PROPERTIES_BYTES) throw new Error('The LZMA properties are too short')
    const model = new LzmaModel(properties)
    const range = new RangeDecoder(input)
    const output = Buffer.alloc(outputSize)
    const positionMask = (1 << model.pb) - 1
    let state = 0
    let [rep0, rep1, rep2, rep3] = [0, 0, 0, 0]
    let position = 0
    while (position < outputSize) {
        const positionState = position & positionMask
        if (range.bit(model.isMatch, (state << 4) + positionState) === 0) {
            output[position] = model.decodeLiteral(range, output, position, state, rep0)
            position += 1
            state = nextStateAfterLiteral(state)
            continue
        }
        let length
        if (range.bit(model.isRep, state) === 1) {
            if (position === 0) throw new Error('The LZMA stream repeats data before its start')
            if (range.bit(model.isRepG0, state) === 0) {
                if (range.bit(model.isRep0Long, (state << 4) + positionState) === 0) {
                    output[position] = output[position - rep0 - 1]
                    position += 1
                    state = state < LITERAL_STATES_LOW_LIMIT ? 9 : 11
                    continue
                }
            } else {
                let distance
                if (range.bit(model.isRepG1, state) === 0) distance = rep1
                else {
                    if (range.bit(model.isRepG2, state) === 0) distance = rep2
                    else {
                        distance = rep3
                        rep3 = rep2
                    }
                    rep2 = rep1
                }
                rep1 = rep0
                rep0 = distance
            }
            length = model.repeatLength.decode(range, positionState)
            state = state < LITERAL_STATES_LOW_LIMIT ? 8 : 11
        } else {
            rep3 = rep2
            rep2 = rep1
            rep1 = rep0
            length = model.length.decode(range, positionState)
            state = state < LITERAL_STATES_LOW_LIMIT ? 7 : 10
            rep0 = model.decodeDistance(range, length)
            if (rep0 === END_MARKER_DISTANCE) break
        }
        length += MATCH_MIN_LENGTH
        if (rep0 >= position) throw new Error('The LZMA stream refers to data before its start')
        for (let copied = 0; copied < length && position < outputSize; copied += 1) {
            output[position] = output[position - rep0 - 1]
            position += 1
        }
    }
    if (position !== outputSize) throw new Error('The LZMA stream ends before the expected size')
    return output
}
