#include <CoreAudio/CoreAudio.h>
#include <CoreFoundation/CoreFoundation.h>
#include <CoreMIDI/CoreMIDI.h>
#include <IOKit/pwr_mgt/IOPMLib.h>
#include <mach/mach_time.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/* ---------- Timebase ---------- */

uint64_t drums_mach_absolute_time(void) {
    return mach_absolute_time();
}

void drums_mach_timebase_info(uint32_t *out_numer, uint32_t *out_denom) {
    mach_timebase_info_data_t info = {1, 1};
    mach_timebase_info(&info);
    if (out_numer) *out_numer = info.numer;
    if (out_denom) *out_denom = info.denom;
}

/* ---------- Wake Lock (IOPMAssertion) ---------- */

int32_t drums_wake_lock_acquire(uint32_t *out_assertion_id) {
    if (!out_assertion_id) return -1;
    CFStringRef reason = CFSTR("Drums Timing Coach active practice session");
    IOPMAssertionID assertion_id = 0;
    IOReturn ret = IOPMAssertionCreateWithName(
        kIOPMAssertionTypePreventUserIdleDisplaySleep,
        kIOPMAssertionLevelOn,
        reason,
        &assertion_id
    );
    if (ret != kIOReturnSuccess) {
        return (int32_t)ret;
    }
    *out_assertion_id = (uint32_t)assertion_id;
    return 0;
}

void drums_wake_lock_release(uint32_t assertion_id) {
    if (assertion_id != 0) {
        IOPMAssertionRelease((IOPMAssertionID)assertion_id);
    }
}

/* ---------- String helpers ---------- */

static void cfstring_to_utf8(CFStringRef str, char *buf, size_t buf_len) {
    if (!buf || buf_len == 0) return;
    buf[0] = '\0';
    if (!str) return;
    if (!CFStringGetCString(str, buf, (CFIndex)buf_len, kCFStringEncodingUTF8)) {
        buf[0] = '\0';
    }
}

/* ---------- CoreMIDI ---------- */

typedef struct {
    char id[64];
    char name[256];
    char manufacturer[256];
    bool is_input;
} DrumsMidiPortInfoC;

typedef void (*DrumsMidiPacketCb)(
    void *ctx,
    const char *port_id,
    const char *port_name,
    uint64_t host_time,
    const uint8_t *bytes,
    uint32_t len
);

typedef void (*DrumsMidiPortsChangedCb)(
    void *ctx,
    const DrumsMidiPortInfoC *inputs,
    uint32_t input_count,
    const DrumsMidiPortInfoC *outputs,
    uint32_t output_count
);

typedef struct {
    char id[64];
    char name[256];
    MIDIEndpointRef endpoint;
} DrumsMidiSourceCtx;

typedef struct {
    char id[64];
    MIDIEndpointRef endpoint;
} DrumsMidiDestEntry;

typedef struct {
    pthread_mutex_t lock;
    pthread_cond_t ready_cond;
    bool ready;
    bool init_ok;
    bool stopping;
    pthread_t thread;
    CFRunLoopRef run_loop;

    MIDIClientRef client;
    MIDIPortRef input_port;
    MIDIPortRef output_port;

    DrumsMidiPacketCb packet_cb;
    DrumsMidiPortsChangedCb ports_cb;
    void *user_ctx;

    DrumsMidiSourceCtx **sources;
    size_t source_count;

    DrumsMidiDestEntry *dests;
    size_t dest_count;
} DrumsMidiBridge;

static void get_endpoint_string(MIDIObjectRef obj, CFStringRef prop, char *buf, size_t len) {
    CFStringRef val = NULL;
    if (MIDIObjectGetStringProperty(obj, prop, &val) == noErr && val != NULL) {
        cfstring_to_utf8(val, buf, len);
        CFRelease(val);
    } else if (len > 0) {
        buf[0] = '\0';
    }
}

static void get_endpoint_unique_id(MIDIObjectRef obj, bool is_input, ItemCount index, char *buf, size_t len) {
    SInt32 uid = 0;
    if (MIDIObjectGetIntegerProperty(obj, kMIDIPropertyUniqueID, &uid) == noErr && uid != 0) {
        snprintf(buf, len, "%d", (int)uid);
    } else {
        snprintf(buf, len, "%s-%lu", is_input ? "in" : "out", (unsigned long)index);
    }
}

static void midi_read_proc(const MIDIPacketList *pktlist, void *read_proc_refcon, void *src_conn_refcon) {
    DrumsMidiBridge *bridge = (DrumsMidiBridge *)read_proc_refcon;
    DrumsMidiSourceCtx *src = (DrumsMidiSourceCtx *)src_conn_refcon;
    if (!bridge || !pktlist || !bridge->packet_cb) return;

    const char *port_id = src ? src->id : "";
    const char *port_name = src ? src->name : "(unnamed)";

    const MIDIPacket *packet = &pktlist->packet[0];
    for (UInt32 i = 0; i < pktlist->numPackets; i++) {
        if (packet->length > 0) {
            uint64_t ts = packet->timeStamp != 0 ? (uint64_t)packet->timeStamp : mach_absolute_time();
            bridge->packet_cb(bridge->user_ctx, port_id, port_name, ts, packet->data, (uint32_t)packet->length);
        }
        packet = MIDIPacketNext(packet);
    }
}

static void midi_disconnect_and_free_sources(DrumsMidiBridge *bridge) {
    for (size_t i = 0; i < bridge->source_count; i++) {
        DrumsMidiSourceCtx *src = bridge->sources[i];
        if (src) {
            MIDIPortDisconnectSource(bridge->input_port, src->endpoint);
            free(src);
        }
    }
    free(bridge->sources);
    bridge->sources = NULL;
    bridge->source_count = 0;
}

static void midi_refresh_ports_locked(DrumsMidiBridge *bridge) {
    midi_disconnect_and_free_sources(bridge);
    free(bridge->dests);
    bridge->dests = NULL;
    bridge->dest_count = 0;

    ItemCount src_count = MIDIGetNumberOfSources();
    DrumsMidiPortInfoC *in_infos = NULL;
    uint32_t in_info_count = 0;
    if (src_count > 0) {
        bridge->sources = (DrumsMidiSourceCtx **)calloc(src_count, sizeof(DrumsMidiSourceCtx *));
        in_infos = (DrumsMidiPortInfoC *)calloc(src_count, sizeof(DrumsMidiPortInfoC));
        for (ItemCount i = 0; i < src_count; i++) {
            MIDIEndpointRef ep = MIDIGetSource(i);
            if (!ep) continue;
            DrumsMidiSourceCtx *ctx = (DrumsMidiSourceCtx *)calloc(1, sizeof(DrumsMidiSourceCtx));
            if (!ctx) continue;
            ctx->endpoint = ep;
            get_endpoint_unique_id(ep, true, i, ctx->id, sizeof(ctx->id));
            get_endpoint_string(ep, kMIDIPropertyDisplayName, ctx->name, sizeof(ctx->name));
            if (ctx->name[0] == '\0') {
                get_endpoint_string(ep, kMIDIPropertyName, ctx->name, sizeof(ctx->name));
            }
            if (ctx->name[0] == '\0') {
                strncpy(ctx->name, "(unnamed)", sizeof(ctx->name) - 1);
            }
            MIDIPortConnectSource(bridge->input_port, ep, ctx);
            bridge->sources[bridge->source_count++] = ctx;

            DrumsMidiPortInfoC *info = &in_infos[in_info_count++];
            strncpy(info->id, ctx->id, sizeof(info->id) - 1);
            strncpy(info->name, ctx->name, sizeof(info->name) - 1);
            get_endpoint_string(ep, kMIDIPropertyManufacturer, info->manufacturer, sizeof(info->manufacturer));
            info->is_input = true;
        }
    }

    ItemCount dst_count = MIDIGetNumberOfDestinations();
    DrumsMidiPortInfoC *out_infos = NULL;
    uint32_t out_info_count = 0;
    if (dst_count > 0) {
        bridge->dests = (DrumsMidiDestEntry *)calloc(dst_count, sizeof(DrumsMidiDestEntry));
        out_infos = (DrumsMidiPortInfoC *)calloc(dst_count, sizeof(DrumsMidiPortInfoC));
        for (ItemCount i = 0; i < dst_count; i++) {
            MIDIEndpointRef ep = MIDIGetDestination(i);
            if (!ep) continue;
            DrumsMidiDestEntry *entry = &bridge->dests[bridge->dest_count++];
            entry->endpoint = ep;
            get_endpoint_unique_id(ep, false, i, entry->id, sizeof(entry->id));

            DrumsMidiPortInfoC *info = &out_infos[out_info_count++];
            strncpy(info->id, entry->id, sizeof(info->id) - 1);
            get_endpoint_string(ep, kMIDIPropertyDisplayName, info->name, sizeof(info->name));
            if (info->name[0] == '\0') {
                get_endpoint_string(ep, kMIDIPropertyName, info->name, sizeof(info->name));
            }
            if (info->name[0] == '\0') {
                strncpy(info->name, "(unnamed)", sizeof(info->name) - 1);
            }
            get_endpoint_string(ep, kMIDIPropertyManufacturer, info->manufacturer, sizeof(info->manufacturer));
            info->is_input = false;
        }
    }

    DrumsMidiPortsChangedCb cb = bridge->ports_cb;
    void *user_ctx = bridge->user_ctx;
    pthread_mutex_unlock(&bridge->lock);
    if (cb) {
        cb(user_ctx, in_infos, in_info_count, out_infos, out_info_count);
    }
    free(in_infos);
    free(out_infos);
    pthread_mutex_lock(&bridge->lock);
}

static void midi_notify_proc(const MIDINotification *message, void *refcon) {
    DrumsMidiBridge *bridge = (DrumsMidiBridge *)refcon;
    if (!bridge || !message) return;
    if (message->messageID == kMIDIMsgSetupChanged ||
        message->messageID == kMIDIMsgObjectAdded ||
        message->messageID == kMIDIMsgObjectRemoved) {
        pthread_mutex_lock(&bridge->lock);
        if (!bridge->stopping) {
            midi_refresh_ports_locked(bridge);
        }
        pthread_mutex_unlock(&bridge->lock);
    }
}

static void *midi_thread_main(void *arg) {
    DrumsMidiBridge *bridge = (DrumsMidiBridge *)arg;
    bridge->run_loop = CFRunLoopGetCurrent();

    OSStatus status = MIDIClientCreate(
        CFSTR("Drums Timing Coach"),
        midi_notify_proc,
        bridge,
        &bridge->client
    );
    bool ok = (status == noErr);
    if (ok) {
        status = MIDIInputPortCreate(
            bridge->client,
            CFSTR("Drums Input"),
            midi_read_proc,
            bridge,
            &bridge->input_port
        );
        ok = (status == noErr);
    }
    if (ok) {
        status = MIDIOutputPortCreate(
            bridge->client,
            CFSTR("Drums Output"),
            &bridge->output_port
        );
        ok = (status == noErr);
    }

    pthread_mutex_lock(&bridge->lock);
    bridge->init_ok = ok;
    bridge->ready = true;
    if (ok) {
        midi_refresh_ports_locked(bridge);
    }
    pthread_cond_signal(&bridge->ready_cond);
    pthread_mutex_unlock(&bridge->lock);

    if (ok) {
        CFRunLoopRun();
    }

    pthread_mutex_lock(&bridge->lock);
    midi_disconnect_and_free_sources(bridge);
    free(bridge->dests);
    bridge->dests = NULL;
    bridge->dest_count = 0;
    if (bridge->input_port) {
        MIDIPortDispose(bridge->input_port);
        bridge->input_port = 0;
    }
    if (bridge->output_port) {
        MIDIPortDispose(bridge->output_port);
        bridge->output_port = 0;
    }
    if (bridge->client) {
        MIDIClientDispose(bridge->client);
        bridge->client = 0;
    }
    bridge->run_loop = NULL;
    pthread_mutex_unlock(&bridge->lock);
    return NULL;
}

DrumsMidiBridge *drums_midi_start(
    DrumsMidiPacketCb packet_cb,
    DrumsMidiPortsChangedCb ports_cb,
    void *user_ctx
) {
    DrumsMidiBridge *bridge = (DrumsMidiBridge *)calloc(1, sizeof(DrumsMidiBridge));
    if (!bridge) return NULL;
    pthread_mutex_init(&bridge->lock, NULL);
    pthread_cond_init(&bridge->ready_cond, NULL);
    bridge->packet_cb = packet_cb;
    bridge->ports_cb = ports_cb;
    bridge->user_ctx = user_ctx;

    if (pthread_create(&bridge->thread, NULL, midi_thread_main, bridge) != 0) {
        pthread_cond_destroy(&bridge->ready_cond);
        pthread_mutex_destroy(&bridge->lock);
        free(bridge);
        return NULL;
    }

    pthread_mutex_lock(&bridge->lock);
    while (!bridge->ready) {
        pthread_cond_wait(&bridge->ready_cond, &bridge->lock);
    }
    bool ok = bridge->init_ok;
    pthread_mutex_unlock(&bridge->lock);

    if (!ok) {
        pthread_join(bridge->thread, NULL);
        pthread_cond_destroy(&bridge->ready_cond);
        pthread_mutex_destroy(&bridge->lock);
        free(bridge);
        return NULL;
    }

    return bridge;
}

void drums_midi_stop(DrumsMidiBridge *bridge) {
    if (!bridge) return;
    pthread_mutex_lock(&bridge->lock);
    bridge->stopping = true;
    CFRunLoopRef rl = bridge->run_loop;
    pthread_mutex_unlock(&bridge->lock);
    if (rl) {
        CFRunLoopStop(rl);
    }
    pthread_join(bridge->thread, NULL);
    pthread_cond_destroy(&bridge->ready_cond);
    pthread_mutex_destroy(&bridge->lock);
    free(bridge);
}

typedef struct {
    MIDISysexSendRequest req;
    uint8_t *data;
} DrumsSysexAlloc;

static void sysex_complete_proc(MIDISysexSendRequest *request) {
    DrumsSysexAlloc *alloc = (DrumsSysexAlloc *)request->completionRefCon;
    if (alloc) {
        free(alloc->data);
        free(alloc);
    }
}

int32_t drums_midi_send(
    DrumsMidiBridge *bridge,
    const char *output_id,
    const uint8_t *bytes,
    uint32_t len,
    uint64_t host_time
) {
    if (!bridge || !output_id || !bytes || len == 0) return -1;

    pthread_mutex_lock(&bridge->lock);
    MIDIEndpointRef dest = 0;
    for (size_t i = 0; i < bridge->dest_count; i++) {
        if (strcmp(bridge->dests[i].id, output_id) == 0) {
            dest = bridge->dests[i].endpoint;
            break;
        }
    }
    MIDIPortRef out_port = bridge->output_port;
    pthread_mutex_unlock(&bridge->lock);

    if (!dest || !out_port) return -2;

    if (bytes[0] == 0xF0) {
        DrumsSysexAlloc *alloc = (DrumsSysexAlloc *)calloc(1, sizeof(DrumsSysexAlloc));
        if (!alloc) return -3;
        alloc->data = (uint8_t *)malloc(len);
        if (!alloc->data) {
            free(alloc);
            return -3;
        }
        memcpy(alloc->data, bytes, len);
        alloc->req.destination = dest;
        alloc->req.data = alloc->data;
        alloc->req.bytesToSend = len;
        alloc->req.complete = false;
        alloc->req.completionProc = sysex_complete_proc;
        alloc->req.completionRefCon = alloc;
        OSStatus st = MIDISendSysex(&alloc->req);
        if (st != noErr) {
            free(alloc->data);
            free(alloc);
            return (int32_t)st;
        }
        return 0;
    }

    uint8_t packet_buf[512];
    if (len + sizeof(MIDIPacketList) > sizeof(packet_buf)) {
        return -4;
    }
    MIDIPacketList *list = (MIDIPacketList *)packet_buf;
    MIDIPacket *cur = MIDIPacketListInit(list);
    if (!cur) return -5;
    cur = MIDIPacketListAdd(list, sizeof(packet_buf), cur, (MIDITimeStamp)host_time, len, bytes);
    if (!cur) return -5;
    OSStatus st = MIDISend(out_port, dest, list);
    return (int32_t)st;
}

/* ---------- CoreAudio HAL Enumeration & Hotplug ---------- */

typedef struct {
    char device_id[256];
    char label[256];
    bool is_default;
    uint32_t channel_count;
    char channel_names[64][64];
    double sample_rate;
} DrumsAudioDeviceInfoC;

static AudioDeviceID find_default_output_device(void) {
    AudioObjectPropertyAddress addr = {
        kAudioHardwarePropertyDefaultOutputDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioDeviceID dev = kAudioObjectUnknown;
    UInt32 size = sizeof(dev);
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, &dev) != noErr) {
        return kAudioObjectUnknown;
    }
    return dev;
}

static AudioDeviceID find_device_by_uid(const char *uid_utf8) {
    if (!uid_utf8 || uid_utf8[0] == '\0') {
        return find_default_output_device();
    }
    CFStringRef uid = CFStringCreateWithCString(kCFAllocatorDefault, uid_utf8, kCFStringEncodingUTF8);
    if (!uid) return kAudioObjectUnknown;

    AudioObjectPropertyAddress addr = {
        kAudioHardwarePropertyTranslateUIDToDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioDeviceID dev = kAudioObjectUnknown;
    UInt32 size = sizeof(dev);
    OSStatus st = AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, sizeof(uid), &uid, &size, &dev);
    CFRelease(uid);
    if (st != noErr) return kAudioObjectUnknown;
    return dev;
}

static uint32_t get_device_output_channel_count(AudioDeviceID dev) {
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyStreamConfiguration,
        kAudioDevicePropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(dev, &addr, 0, NULL, &size) != noErr || size == 0) {
        return 0;
    }
    AudioBufferList *list = (AudioBufferList *)malloc(size);
    if (!list) return 0;
    uint32_t total = 0;
    if (AudioObjectGetPropertyData(dev, &addr, 0, NULL, &size, list) == noErr) {
        for (UInt32 i = 0; i < list->mNumberBuffers; i++) {
            total += list->mBuffers[i].mNumberChannels;
        }
    }
    free(list);
    return total;
}

static bool get_device_string_prop(AudioDeviceID dev, AudioObjectPropertySelector sel, char *buf, size_t len) {
    AudioObjectPropertyAddress addr = {
        sel,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    CFStringRef str = NULL;
    UInt32 size = sizeof(str);
    if (AudioObjectGetPropertyData(dev, &addr, 0, NULL, &size, &str) == noErr && str != NULL) {
        cfstring_to_utf8(str, buf, len);
        CFRelease(str);
        return buf[0] != '\0';
    }
    buf[0] = '\0';
    return false;
}

static double get_device_sample_rate(AudioDeviceID dev) {
    // Prefer Global scope nominal sample rate (canonical on macOS; some drivers reject ScopeOutput).
    Float64 sr = 0.0;
    UInt32 size = sizeof(sr);
    AudioObjectPropertyAddress global_addr = {
        kAudioDevicePropertyNominalSampleRate,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(dev, &global_addr, 0, NULL, &size, &sr) == noErr && sr > 0.0) {
        return (double)sr;
    }

    sr = 0.0;
    size = sizeof(sr);
    AudioObjectPropertyAddress out_addr = {
        kAudioDevicePropertyNominalSampleRate,
        kAudioDevicePropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(dev, &out_addr, 0, NULL, &size, &sr) == noErr && sr > 0.0) {
        return (double)sr;
    }

    AudioStreamBasicDescription desc;
    memset(&desc, 0, sizeof(desc));
    size = sizeof(desc);
    AudioObjectPropertyAddress fmt_addr = {
        kAudioDevicePropertyStreamFormat,
        kAudioDevicePropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(dev, &fmt_addr, 0, NULL, &size, &desc) == noErr && desc.mSampleRate > 0.0) {
        return (double)desc.mSampleRate;
    }

    return 48000.0;
}

static void get_output_channel_name(AudioDeviceID dev, uint32_t ch_one_based, char *buf, size_t len) {
    AudioObjectPropertyAddress addr = {
        kAudioObjectPropertyElementName,
        kAudioDevicePropertyScopeOutput,
        ch_one_based
    };
    CFStringRef str = NULL;
    UInt32 size = sizeof(str);
    if (AudioObjectGetPropertyData(dev, &addr, 0, NULL, &size, &str) == noErr && str != NULL) {
        cfstring_to_utf8(str, buf, len);
        CFRelease(str);
        if (buf[0] != '\0') return;
    }
    snprintf(buf, len, "Playback %u", ch_one_based);
}

int32_t drums_audio_list_devices(DrumsAudioDeviceInfoC **out_devices, uint32_t *out_count) {
    if (!out_devices || !out_count) return -1;
    *out_devices = NULL;
    *out_count = 0;

    AudioObjectPropertyAddress addr = {
        kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &addr, 0, NULL, &size) != noErr || size == 0) {
        return 0;
    }
    uint32_t total_devs = size / sizeof(AudioDeviceID);
    AudioDeviceID *devs = (AudioDeviceID *)malloc(size);
    if (!devs) return -2;
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, devs) != noErr) {
        free(devs);
        return -3;
    }

    AudioDeviceID default_dev = find_default_output_device();
    DrumsAudioDeviceInfoC *infos = (DrumsAudioDeviceInfoC *)calloc(total_devs, sizeof(DrumsAudioDeviceInfoC));
    if (!infos) {
        free(devs);
        return -2;
    }
    uint32_t count = 0;
    for (uint32_t i = 0; i < total_devs; i++) {
        AudioDeviceID dev = devs[i];
        uint32_t ch = get_device_output_channel_count(dev);
        if (ch == 0) continue;

        DrumsAudioDeviceInfoC *info = &infos[count++];
        if (!get_device_string_prop(dev, kAudioDevicePropertyDeviceUID, info->device_id, sizeof(info->device_id))) {
            snprintf(info->device_id, sizeof(info->device_id), "dev-%u", (unsigned int)dev);
        }
        if (!get_device_string_prop(dev, kAudioObjectPropertyName, info->label, sizeof(info->label))) {
            strncpy(info->label, info->device_id, sizeof(info->label) - 1);
        }
        info->is_default = (dev == default_dev);
        info->channel_count = ch;
        info->sample_rate = get_device_sample_rate(dev);

        uint32_t named = ch < 64 ? ch : 64;
        for (uint32_t c = 0; c < named; c++) {
            get_output_channel_name(dev, c + 1, info->channel_names[c], sizeof(info->channel_names[c]));
        }
    }

    free(devs);
    *out_devices = infos;
    *out_count = count;
    return 0;
}

void drums_audio_free_devices(DrumsAudioDeviceInfoC *devices) {
    free(devices);
}

typedef void (*DrumsAudioDevicesChangedCb)(void *ctx);

typedef struct {
    DrumsAudioDevicesChangedCb cb;
    void *ctx;
} DrumsAudioListener;

static OSStatus audio_hardware_listener_proc(
    AudioObjectID in_object_id,
    UInt32 in_num_addresses,
    const AudioObjectPropertyAddress *in_addresses,
    void *in_client_data
) {
    (void)in_object_id;
    (void)in_num_addresses;
    (void)in_addresses;
    DrumsAudioListener *listener = (DrumsAudioListener *)in_client_data;
    if (listener && listener->cb) {
        listener->cb(listener->ctx);
    }
    return noErr;
}

DrumsAudioListener *drums_audio_register_device_listener(DrumsAudioDevicesChangedCb cb, void *ctx) {
    DrumsAudioListener *listener = (DrumsAudioListener *)calloc(1, sizeof(DrumsAudioListener));
    if (!listener) return NULL;
    listener->cb = cb;
    listener->ctx = ctx;

    AudioObjectPropertyAddress devices_addr = {
        kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioObjectPropertyAddress default_addr = {
        kAudioHardwarePropertyDefaultOutputDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioObjectAddPropertyListener(kAudioObjectSystemObject, &devices_addr, audio_hardware_listener_proc, listener);
    AudioObjectAddPropertyListener(kAudioObjectSystemObject, &default_addr, audio_hardware_listener_proc, listener);
    return listener;
}

void drums_audio_unregister_device_listener(DrumsAudioListener *listener) {
    if (!listener) return;
    AudioObjectPropertyAddress devices_addr = {
        kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioObjectPropertyAddress default_addr = {
        kAudioHardwarePropertyDefaultOutputDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioObjectRemovePropertyListener(kAudioObjectSystemObject, &devices_addr, audio_hardware_listener_proc, listener);
    AudioObjectRemovePropertyListener(kAudioObjectSystemObject, &default_addr, audio_hardware_listener_proc, listener);
    free(listener);
}

/* ---------- CoreAudio HAL Output Stream ---------- */

#define DRUMS_MAX_AUDIO_BUFFERS 64

typedef struct {
    float *data;
    uint32_t num_channels;
    uint32_t num_frames;
} DrumsAudioBufferDesc;

typedef void (*DrumsAudioRenderCb)(
    void *ctx,
    DrumsAudioBufferDesc *buffers,
    uint32_t buffer_count,
    double sample_rate,
    uint64_t now_host_time,
    uint64_t output_host_time,
    double hardware_latency_ms
);

typedef struct {
    AudioDeviceID device_id;
    AudioDeviceIOProcID io_proc_id;
    double sample_rate;
    double hardware_latency_ms;
    bool is_float;
    DrumsAudioRenderCb render_cb;
    void *user_ctx;
} DrumsAudioStream;

static double compute_device_latency_ms(AudioDeviceID dev, double sample_rate) {
    if (sample_rate <= 0.0) return 0.0;
    UInt32 dev_latency = 0;
    UInt32 size = sizeof(dev_latency);
    AudioObjectPropertyAddress dev_addr = {
        kAudioDevicePropertyLatency,
        kAudioDevicePropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(dev, &dev_addr, 0, NULL, &size, &dev_latency) != noErr) {
        dev_latency = 0;
    }

    UInt32 safety_offset = 0;
    size = sizeof(safety_offset);
    AudioObjectPropertyAddress safety_addr = {
        kAudioDevicePropertySafetyOffset,
        kAudioDevicePropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(dev, &safety_addr, 0, NULL, &size, &safety_offset) != noErr) {
        safety_offset = 0;
    }

    UInt32 buffer_frames = 0;
    size = sizeof(buffer_frames);
    AudioObjectPropertyAddress buf_addr = {
        kAudioDevicePropertyBufferFrameSize,
        kAudioDevicePropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(dev, &buf_addr, 0, NULL, &size, &buffer_frames) != noErr) {
        buffer_frames = 0;
    }

    return ((double)(dev_latency + safety_offset + buffer_frames) / sample_rate) * 1000.0;
}

static bool is_device_output_float(AudioDeviceID dev) {
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyStreamFormat,
        kAudioDevicePropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    AudioStreamBasicDescription desc;
    memset(&desc, 0, sizeof(desc));
    UInt32 size = sizeof(desc);
    if (AudioObjectGetPropertyData(dev, &addr, 0, NULL, &size, &desc) != noErr) {
        return true; // CoreAudio HAL IOProc delivers 32-bit float by default on macOS.
    }
    return (desc.mFormatFlags & kAudioFormatFlagIsFloat) != 0;
}

static OSStatus audio_io_proc(
    AudioDeviceID in_device,
    const AudioTimeStamp *in_now,
    const AudioBufferList *in_input_data,
    const AudioTimeStamp *in_input_time,
    AudioBufferList *out_output_data,
    const AudioTimeStamp *in_output_time,
    void *in_client_data
) {
    (void)in_device;
    (void)in_input_data;
    (void)in_input_time;
    DrumsAudioStream *stream = (DrumsAudioStream *)in_client_data;
    if (!stream || !out_output_data) return noErr;

    DrumsAudioBufferDesc descs[DRUMS_MAX_AUDIO_BUFFERS];
    uint32_t desc_count = 0;

    for (UInt32 i = 0; i < out_output_data->mNumberBuffers; i++) {
        AudioBuffer *buf = &out_output_data->mBuffers[i];
        if (!buf->mData || buf->mDataByteSize == 0) continue;
        memset(buf->mData, 0, buf->mDataByteSize);

        if (stream->is_float && desc_count < DRUMS_MAX_AUDIO_BUFFERS && buf->mNumberChannels > 0) {
            uint32_t total_floats = buf->mDataByteSize / (uint32_t)sizeof(float);
            uint32_t num_frames = total_floats / buf->mNumberChannels;
            descs[desc_count].data = (float *)buf->mData;
            descs[desc_count].num_channels = buf->mNumberChannels;
            descs[desc_count].num_frames = num_frames;
            desc_count++;
        }
    }

    if (desc_count > 0 && stream->render_cb) {
        uint64_t now_ht = (in_now && (in_now->mFlags & kAudioTimeStampHostTimeValid))
            ? in_now->mHostTime
            : mach_absolute_time();
        uint64_t out_ht = (in_output_time && (in_output_time->mFlags & kAudioTimeStampHostTimeValid))
            ? in_output_time->mHostTime
            : now_ht;
        stream->render_cb(
            stream->user_ctx,
            descs,
            desc_count,
            stream->sample_rate,
            now_ht,
            out_ht,
            stream->hardware_latency_ms
        );
    }

    return noErr;
}

DrumsAudioStream *drums_audio_stream_start(
    const char *device_uid_utf8,
    DrumsAudioRenderCb render_cb,
    void *user_ctx,
    double *out_sample_rate,
    double *out_latency_ms
) {
    AudioDeviceID dev = find_device_by_uid(device_uid_utf8);
    if (dev == kAudioObjectUnknown) return NULL;

    DrumsAudioStream *stream = (DrumsAudioStream *)calloc(1, sizeof(DrumsAudioStream));
    if (!stream) return NULL;
    stream->device_id = dev;
    stream->sample_rate = get_device_sample_rate(dev);
    stream->hardware_latency_ms = compute_device_latency_ms(dev, stream->sample_rate);
    stream->is_float = is_device_output_float(dev);
    stream->render_cb = render_cb;
    stream->user_ctx = user_ctx;

    OSStatus st = AudioDeviceCreateIOProcID(dev, audio_io_proc, stream, &stream->io_proc_id);
    if (st != noErr) {
        free(stream);
        return NULL;
    }
    st = AudioDeviceStart(dev, stream->io_proc_id);
    if (st != noErr) {
        AudioDeviceDestroyIOProcID(dev, stream->io_proc_id);
        free(stream);
        return NULL;
    }

    if (out_sample_rate) *out_sample_rate = stream->sample_rate;
    if (out_latency_ms) *out_latency_ms = stream->hardware_latency_ms;
    return stream;
}

void drums_audio_stream_stop(DrumsAudioStream *stream) {
    if (!stream) return;
    AudioDeviceStop(stream->device_id, stream->io_proc_id);
    AudioDeviceDestroyIOProcID(stream->device_id, stream->io_proc_id);
    free(stream);
}
