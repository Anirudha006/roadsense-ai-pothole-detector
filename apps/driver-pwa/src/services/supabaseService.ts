// RoadSense AI (Team Number: 07)
// Driver PWA Edge -> Supabase Cloud Integration

import { Capacitor, CapacitorHttp } from '@capacitor/core';

const metaEnv = (import.meta as any).env || {};
const SUPABASE_URL = metaEnv.VITE_SUPABASE_URL || 'https://qgzmzjhuhsusbixuhrjb.supabase.co';
const SUPABASE_ANON_KEY = metaEnv.VITE_SUPABASE_ANON_KEY || 'sb_publishable_p7VjDkLhxJKghjnCVc8RXQ_Z-n3FAel';
const VERIFICATION_AGENT_URL =
  metaEnv.VITE_VERIFICATION_AGENT_URL || 'https://roadsense-ai-pothole-detector.vercel.app/api/verify-hazard';

export interface EdgeHazardPayload {
  hazardId: string;
  latitude: number;
  longitude: number;
  altitude?: number;
  speedKmh?: number;
  heading?: number;
  confidence: number;
  severity: 'low' | 'medium' | 'high' | 'critical';
  bbox?: Record<string, number>;
  yoloLabel?: string;
  imageUrl?: string;
}

export class DriverCloudSyncService {
  private static getHeaders() {
    return {
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': 'return=minimal',
    };
  }

  private static async sendHttp(
    url: string,
    method: 'GET' | 'POST' | 'PATCH',
    headers: Record<string, string>,
    data?: any
  ): Promise<{ ok: boolean; status: number; data: any }> {
    if (Capacitor.isNativePlatform()) {
      const res = await CapacitorHttp.request({
        url,
        method,
        headers,
        data,
      });
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        data: res.data,
      };
    }

    const res = await fetch(url, {
      method,
      headers,
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    let parsed: any = null;
    try {
      const txt = await res.text();
      parsed = txt ? JSON.parse(txt) : null;
    } catch {
      parsed = null;
    }
    return { ok: res.ok, status: res.status, data: parsed };
  }

  /**
   * AI Verification Agent Gatekeeper: asks Gemini 2.5 Flash on Vercel whether the image
   * is an actual outdoor road pothole/hazard before uploading to Supabase & Admin Portal.
   */
  static async verifyHazardWithAgent(params: {
    imageBase64: string;
    speedKmh: number;
    hazardClass?: string;
    confidence: number;
  }): Promise<{ verified: boolean; defectType?: string; reason?: string }> {
    try {
      const res = await this.sendHttp(
        VERIFICATION_AGENT_URL,
        'POST',
        { 'Content-Type': 'application/json' },
        params
      );
      if (res.ok && res.data) {
        return {
          verified: Boolean(res.data.verified),
          defectType: res.data.defectType,
          reason: res.data.reason,
        };
      }
      return { verified: false, reason: `HTTP ${res.status}` };
    } catch (err) {
      return { verified: false, reason: 'Verification agent unreachable' };
    }
  }

  /**
   * Edge telematics stream: verify with AI Gatekeeper, then push real road pothole to Supabase
   */
  static async streamDetectionToCloud(hazard: EdgeHazardPayload): Promise<boolean> {
    try {
      const speed = hazard.speedKmh ?? 0;
      // Gate 1: Block stationary/indoor detections (< 5 km/h)
      if (speed < 5) {
        console.info('[RoadSenseAgent] Blocked stationary detection (<5 km/h):', hazard.hazardId);
        return false;
      }

      // Gate 2: If a camera snapshot is attached, verify with Gemini 2.5 Flash Agent before publishing
      let verifiedLabel = hazard.yoloLabel ?? `0 0.5 0.5 0.3 0.3`;
      if (hazard.imageUrl && hazard.imageUrl.startsWith('data:image')) {
        const agentResult = await this.verifyHazardWithAgent({
          imageBase64: hazard.imageUrl,
          speedKmh: speed,
          hazardClass: hazard.yoloLabel || 'pothole',
          confidence: hazard.confidence,
        });

        if (!agentResult.verified) {
          console.warn('[RoadSenseAgent] Rejected fake detection:', agentResult.reason);
          return false;
        }
        verifiedLabel = `verified:${agentResult.defectType || 'pothole'} ${verifiedLabel}`;
        console.info('[RoadSenseAgent] Approved real road hazard:', agentResult.reason);
      }

      const pointWkt = `POINT(${hazard.longitude} ${hazard.latitude})`;
      const payload = {
        hazard_id: hazard.hazardId,
        image_url: hazard.imageUrl || `supabase://pothole-training-images/${hazard.hazardId}.jpg`,
        gps_location: pointWkt,
        latitude: hazard.latitude,
        longitude: hazard.longitude,
        altitude: hazard.altitude ?? 762.0,
        speed_kmh: speed,
        heading: hazard.heading ?? 0.0,
        confidence: hazard.confidence,
        severity: hazard.severity,
        bbox: hazard.bbox ?? null,
        yolo_label: verifiedLabel,
      };

      const res = await this.sendHttp(
        `${SUPABASE_URL}/rest/v1/pothole_training_images`,
        'POST',
        this.getHeaders(),
        payload
      );

      return res.ok;
    } catch {
      // Graceful offline queueing - driver app continues uninterrupted
      return false;
    }
  }

  /**
   * Sync a genuine surveyed road trip path (green corridor) to Supabase
   * Uses PATCH-then-POST so it works cleanly without requiring a unique constraint on hazard_id
   */
  static async syncSurveyedRoute(
    tripId: string,
    path: [number, number][],
    distanceKm: number
  ): Promise<boolean> {
    if (!path || path.length < 2) return false;
    try {
      const normalizedId = tripId.startsWith('survey_trip_') ? tripId : `survey_trip_${tripId}`;
      const safeDistKm = Number.isFinite(distanceKm) && distanceKm >= 0 ? Number(distanceKm.toFixed(2)) : 0;
      const lastPt = path[path.length - 1];
      const pointWkt = `POINT(${lastPt[1]} ${lastPt[0]})`;
      const payload = {
        hazard_id: normalizedId,
        image_url: `survey://trip/${tripId}`,
        gps_location: pointWkt,
        latitude: lastPt[0],
        longitude: lastPt[1],
        altitude: 762.0,
        speed_kmh: 0.0,
        heading: 0.0,
        confidence: 1.0,
        severity: 'low',
        bbox: {
          type: 'survey_path',
          distanceKm: safeDistKm,
          path,
        },
        yolo_label: `survey_route ${safeDistKm.toFixed(2)}km`,
      };

      // 1. Try PATCH existing trip row first via native CapacitorHttp
      const patchRes = await this.sendHttp(
        `${SUPABASE_URL}/rest/v1/pothole_training_images?hazard_id=eq.${encodeURIComponent(normalizedId)}`,
        'PATCH',
        {
          ...this.getHeaders(),
          Prefer: 'return=representation',
        },
        payload
      );

      if (patchRes.ok && Array.isArray(patchRes.data) && patchRes.data.length > 0) {
        console.info('[RoadSenseSync] PATCH survey OK:', normalizedId, safeDistKm);
        return true;
      }

      // 2. Insert new trip row if none existed yet
      const postRes = await this.sendHttp(
        `${SUPABASE_URL}/rest/v1/pothole_training_images`,
        'POST',
        this.getHeaders(),
        payload
      );

      if (!postRes.ok) {
        console.warn('[RoadSenseSync] POST survey failed:', postRes.status, JSON.stringify(postRes.data));
      } else {
        console.info('[RoadSenseSync] POST survey OK:', normalizedId, safeDistKm);
      }
      return postRes.ok;
    } catch (err) {
      console.warn('[RoadSenseSync] syncSurveyedRoute exception:', err);
      return false;
    }
  }

  /**
   * Fetch genuine surveyed potholes from Supabase for real Normal Mode ahead-warnings
   */
  static async fetchCloudHazards(): Promise<any[]> {
    try {
      const res = await this.sendHttp(
        `${SUPABASE_URL}/rest/v1/pothole_training_images?hazard_id=not.like.survey_trip_*&order=created_at.desc&limit=200`,
        'GET',
        {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        }
      );
      if (!res.ok) return [];
      const rows = Array.isArray(res.data) ? res.data : [];
      return (rows || []).map((r: any) => ({
        id: r.hazard_id || r.id,
        lat: Number(r.latitude),
        lon: Number(r.longitude),
        class: r.yolo_label?.includes('water') ? 'waterlogging' : r.yolo_label?.includes('crack') ? 'crack' : 'pothole',
        severity: r.severity || 'medium',
        severityScore: r.severity === 'critical' ? 90 : r.severity === 'high' ? 75 : 55,
        confidence: Number(r.confidence || 0.85),
        speedKmh: Number(r.speed_kmh || 0),
        heading: Number(r.heading || 0),
        firstSeen: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
        lastSeen: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
        verificationCount: 1,
        status: 'reported',
        imageUrl: r.image_url,
      }));
    } catch {
      return [];
    }
  }

  /**
   * Fetch genuine surveyed road paths from Supabase
   */
  static async fetchSurveyedRoutes(): Promise<{ id: string; distanceKm: number; path: [number, number][] }[]> {
    try {
      const res = await this.sendHttp(
        `${SUPABASE_URL}/rest/v1/pothole_training_images?hazard_id=like.survey_trip_*&select=hazard_id,bbox&order=created_at.desc&limit=100`,
        'GET',
        {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        }
      );
      if (!res.ok) return [];
      const rows = Array.isArray(res.data) ? res.data : [];
      return (rows || [])
        .map((r: any) => ({
          id: r.hazard_id,
          distanceKm: Number(r.bbox?.distanceKm || 0),
          path: Array.isArray(r.bbox?.path) ? r.bbox.path : [],
        }))
        .filter((r: any) => r.path.length > 1);
    } catch {
      return [];
    }
  }
}
