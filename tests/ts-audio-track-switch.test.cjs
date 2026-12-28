const assert = require('node:assert/strict');
const test = require('node:test');
const loadSource = require('./helpers/load-source.cjs');
const { concatBytes } = require('./helpers/bytes.cjs');
const { adtsFrame } = require('./helpers/aac.cjs');

function buildPMT(version, entries) {
    // Program 1, PCR PID 256, no program descriptors.
    // The PMT parser does not validate the trailing CRC bytes.
    const bytes = [
        0x02, 0xb0, 0x00, 0, 1, 0xc1 | (version << 1), 0, 0,
        0xe1, 0x00, 0xf0, 0
    ];
    for (const entry of entries) {
        const descriptors = entry.descriptors ?? [];
        bytes.push(
            entry.streamType,
            0xe0 | ((entry.pid >> 8) & 0x1f),
            entry.pid & 0xff,
            0xf0 | ((descriptors.length >> 8) & 0x0f),
            descriptors.length & 0xff,
            ...descriptors
        );
    }
    bytes.push(0, 0, 0, 0);
    const sectionLength = bytes.length - 3;
    bytes[1] = 0xb0 | ((sectionLength >> 8) & 0x0f);
    bytes[2] = sectionLength & 0xff;
    return Uint8Array.from(bytes);
}

function aacEntry(pid) {
    return { streamType: 0x0f, pid };
}

function opusEntry(pid, channels = 2) {
    return {
        streamType: 0x06,
        pid,
        descriptors: [
            0x05, 0x04, 0x4f, 0x70, 0x75, 0x73,  // registration descriptor "Opus"
            0x7f, 0x02, 0x80, channels            // DVB extension descriptor
        ]
    };
}

function aacPMT(version, pids) {
    return buildPMT(version, pids.map(aacEntry));
}

function encodePts(pts) {
    return Uint8Array.of(
        0x21 | (((pts / 1073741824) & 0x07) << 1),
        (pts >>> 22) & 0xff,
        0x01 | (((pts >>> 15) & 0x7f) << 1),
        (pts >>> 7) & 0xff,
        0x01 | ((pts & 0x7f) << 1)
    );
}

function pesPacket(pts, payload) {
    const length = 8 + payload.length;
    const header = new Uint8Array(14);
    header.set([0x00, 0x00, 0x01, 0xc0, length >> 8, length & 0xff], 0);
    header[6] = 0x80;
    header[7] = 0x80;
    header[8] = 0x05;
    header.set(encodePts(pts), 9);
    return concatBytes(header, payload);
}

function tsPacket(pid, payload) {
    const packet = new Uint8Array(188);
    packet.fill(0xff);
    packet[0] = 0x47;
    packet[1] = 0x40 | ((pid >> 8) & 0x1f);
    packet[2] = pid & 0xff;
    if (payload.length === 184) {
        packet[3] = 0x10;
        packet.set(payload, 4);
    } else {
        const adaptationLength = 183 - payload.length;
        packet[3] = 0x30;
        packet[4] = adaptationLength;
        if (adaptationLength > 0) {
            packet[5] = 0x00;
        }
        packet.set(payload, 5 + adaptationLength);
    }
    return packet;
}

function createDemuxer() {
    const load = loadSource();
    const TSDemuxer = load('demux/ts-demuxer.ts').default;
    const demuxer = new TSDemuxer({ ts_packet_size: 188, sync_offset: 0 }, {});
    demuxer.current_program_ = 1;
    demuxer.onError = () => {};
    demuxer.onMediaInfo = () => {};
    demuxer.onTrackMetadata = () => {};
    demuxer.onDataAvailable = () => {};
    return demuxer;
}

function collectAudioFrames(demuxer) {
    const frames = [];
    demuxer.onDataAvailable = (audioTrack) => {
        if (audioTrack === null) {
            return;
        }
        for (const sample of audioTrack.samples) {
            frames.push(sample.unit[0]);
        }
        audioTrack.samples = [];
        audioTrack.length = 0;
    };
    return frames;
}

function parsePackets(demuxer, packets) {
    const data = concatBytes(...packets);
    demuxer.parseChunks(data.buffer, 0);
}

const PIDS = [0x101, 0x102, 0x103, 0x104];

test('TS PMT audio selection switches to an arbitrary AAC track index', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(aacPMT(0, PIDS));
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);

    demuxer.switchAudioIndex(2);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x103);

    demuxer.switchAudioIndex(0);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);

    demuxer.switchAudioIndex(3);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x104);
});

test('TS PMT audio selection falls back to primary when the index is invalid', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(aacPMT(0, PIDS));
    demuxer.switchAudioIndex(3);

    demuxer.switchAudioIndex(10);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);

    demuxer.switchAudioIndex(-1);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);

    demuxer.switchAudioIndex(1.5);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);

    demuxer.switchAudioIndex('2');
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);

    demuxer.switchAudioIndex(undefined);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);
});

test('TS PMT out-of-range audio selection applies when the track appears later', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(aacPMT(0, [0x101, 0x102]));

    demuxer.switchAudioIndex(2);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);

    demuxer.parsePMT(aacPMT(1, [0x101, 0x102, 0x103]));
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x103);
});

test('TS PMT audio selection is applied on the next PMT after switching before it arrives', () => {
    const demuxer = createDemuxer();
    demuxer.switchAudioIndex(2);
    demuxer.parsePMT(aacPMT(0, PIDS));
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x103);

    demuxer.parsePMT(aacPMT(1, PIDS));
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x103);
});

test('TS PMT primary and secondary selection keeps the second audio track', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(aacPMT(0, PIDS));

    demuxer.switchSecondaryAudio();
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x102);
    demuxer.parsePMT(aacPMT(1, PIDS));
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x102);

    demuxer.switchPrimaryAudio();
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);
});

test('TS PMT audio selection clears incomplete frames when the selected PID changes', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(aacPMT(0, PIDS));
    demuxer.aac_last_incomplete_data_ = Uint8Array.of(1, 2, 3);

    demuxer.parsePMT(aacPMT(1, PIDS));
    assert.deepEqual(demuxer.aac_last_incomplete_data_, Uint8Array.of(1, 2, 3));

    demuxer.switchAudioIndex(2);
    assert.equal(demuxer.aac_last_incomplete_data_, null);
});

test('TS PMT without audio clears incomplete audio frames', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(aacPMT(0, PIDS));
    demuxer.aac_last_incomplete_data_ = Uint8Array.of(1, 2, 3);
    demuxer.mp3_last_incomplete_data_ = Uint8Array.of(4, 5, 6);

    demuxer.parsePMT(buildPMT(1, []));
    assert.equal(demuxer.aac_last_incomplete_data_, null);
    assert.equal(demuxer.mp3_last_incomplete_data_, null);
});

test('TS PMT keeps Opus primary when Opus precedes AAC', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(buildPMT(0, [opusEntry(0x102), aacEntry(0x101)]));

    assert.deepEqual(Array.from(demuxer.audio_streams_, stream => stream.pid), [0x102, 0x101]);
    assert.equal(demuxer.pmt_.common_pids.opus, 0x102);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, undefined);
    assert.equal(demuxer.audio_metadata_.codec, 'opus');
});

test('TS PMT selects AAC primary when AAC precedes Opus and can select Opus before audio starts', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(buildPMT(0, [aacEntry(0x101), opusEntry(0x102)]));

    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);
    assert.equal(demuxer.pmt_.common_pids.opus, undefined);

    demuxer.switchAudioIndex(1);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, undefined);
    assert.equal(demuxer.pmt_.common_pids.opus, 0x102);
    assert.equal(demuxer.audio_metadata_.codec, 'opus');
});

test('TS Opus primary commits its codec during PMT parsing and rejects switching to AAC', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(buildPMT(0, [opusEntry(0x102), aacEntry(0x101)]));
    assert.equal(demuxer.pmt_.common_pids.opus, 0x102);

    demuxer.switchAudioIndex(1);
    assert.equal(demuxer.pmt_.common_pids.opus, 0x102);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, undefined);
    assert.equal(demuxer.preferred_audio_index, null);
});

test('TS audio selection keeps the current track instead of changing codec after audio init', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(buildPMT(0, [
        aacEntry(0x101),
        { streamType: 0x81, pid: 0x102 }
    ]));
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);

    parsePackets(demuxer, [
        tsPacket(0x101, pesPacket(90000, adtsFrame(1, 32)))
    ]);
    assert.equal(demuxer.audio_init_segment_dispatched_, true);
    assert.equal(demuxer.committed_audio_codec_family_, 'aac');

    demuxer.switchAudioIndex(1);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);
    assert.equal(demuxer.pmt_.common_pids.ac3, undefined);
    assert.equal(demuxer.preferred_audio_index, null);
});

test('TS audio codec guard survives a PMT without audio and a different codec-only PMT', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(aacPMT(0, [0x101]));
    parsePackets(demuxer, [tsPacket(0x101, pesPacket(90000, adtsFrame(1, 32)))]);
    assert.equal(demuxer.committed_audio_codec_family_, 'aac');

    // A PMT without any audio removes the selected track but keeps the committed codec.
    demuxer.parsePMT(buildPMT(1, []));
    assert.equal(demuxer.selected_audio_pid_, null);

    // Another codec is still rejected because the MSE audio SourceBuffer was initialized with AAC.
    demuxer.parsePMT(buildPMT(2, [{ streamType: 0x81, pid: 0x102 }]));
    assert.equal(demuxer.pmt_.common_pids.ac3, undefined);
    assert.equal(demuxer.selected_audio_pid_, null);

    // AAC coming back is accepted and resumes audio.
    demuxer.parsePMT(aacPMT(3, [0x103]));
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x103);
});

test('TS audio codec guard keeps AAC when the old PID disappears and only another codec track is present', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(aacPMT(0, [0x101]));
    parsePackets(demuxer, [tsPacket(0x101, pesPacket(90000, adtsFrame(1, 32)))]);

    // Only AC3 remains: keep audio unselected instead of reusing the AAC SourceBuffer.
    demuxer.parsePMT(buildPMT(1, [{ streamType: 0x81, pid: 0x102 }]));
    assert.equal(demuxer.pmt_.common_pids.ac3, undefined);
    assert.equal(demuxer.selected_audio_pid_, null);
});

test('TS audio codec guard picks an AAC track when the primary track changes to AC3', () => {
    const demuxer = createDemuxer();
    demuxer.parsePMT(aacPMT(0, [0x101]));
    parsePackets(demuxer, [tsPacket(0x101, pesPacket(90000, adtsFrame(1, 32)))]);

    // The PMT order changes so the primary is now AC3, but the previously selected AAC PID remains.
    demuxer.parsePMT(buildPMT(1, [
        { streamType: 0x81, pid: 0x102 },
        aacEntry(0x101)
    ]));
    assert.equal(demuxer.pmt_.common_pids.ac3, undefined);
    assert.equal(demuxer.pmt_.common_pids.adts_aac, 0x101);
});

test('TS audio selection processes PES only for the newly selected PID', () => {
    const demuxer = createDemuxer();
    const frames = collectAudioFrames(demuxer);
    demuxer.parsePMT(aacPMT(0, [0x101, 0x102]));
    demuxer.switchAudioIndex(1);

    parsePackets(demuxer, [
        tsPacket(0x101, pesPacket(90000, adtsFrame(1, 32))),
        tsPacket(0x102, pesPacket(90000, adtsFrame(2, 32)))
    ]);

    assert.deepEqual(frames, [2]);
});

test('TS audio selection regenerates the init segment when the selected AAC config changes', () => {
    const demuxer = createDemuxer();
    const metadata = [];
    demuxer.onTrackMetadata = (type, info) => {
        if (type === 'audio') {
            metadata.push(info.audioSampleRate);
        }
    };
    demuxer.parsePMT(aacPMT(0, [0x101, 0x102]));

    const frame44100 = adtsFrame(1, 32);
    const frame48000 = adtsFrame(2, 32);
    frame48000[2] = (frame48000[2] & 0xc3) | (3 << 2);  // sampling_frequency_index 3 = 48 kHz
    parsePackets(demuxer, [tsPacket(0x101, pesPacket(90000, frame44100))]);
    demuxer.switchAudioIndex(1);
    parsePackets(demuxer, [tsPacket(0x102, pesPacket(180000, frame48000))]);

    assert.deepEqual(metadata, [44100, 48000]);
});
