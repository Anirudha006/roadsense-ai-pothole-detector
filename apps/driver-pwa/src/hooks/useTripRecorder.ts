import { useState, useRef, useEffect, useCallback } from 'react';
import { Trip, GPSPoint, Hazard, haversineDistance } from '@roadsense/shared';
import { localStorageService } from '../services/local-storage';
import { DriverCloudSyncService } from '../services/supabaseService';

export function useTripRecorder() {
  const [isRecording, setIsRecording] = useState(false);
  const [currentTrip, setCurrentTrip] = useState<Trip | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [hazardCount, setHazardCount] = useState(0);

  const timerRef = useRef<any>(null);
  const lastPointRef = useRef<GPSPoint | null>(null);
  const isRecordingRef = useRef(false);
  const latestTripRef = useRef<Trip | null>(null);
  const hazardCountRef = useRef(0);

  const startTrip = useCallback(() => {
    const newTrip: Trip = {
      id: `trip_${Date.now()}`,
      startTime: Date.now(),
      totalDistanceMeters: 0,
      potholesDetected: 0,
      path: [],
      syncStatus: 'pending',
    };

    isRecordingRef.current = true;
    latestTripRef.current = newTrip;
    hazardCountRef.current = 0;
    setCurrentTrip(newTrip);
    setIsRecording(true);
    setElapsedSeconds(0);
    setHazardCount(0);
    lastPointRef.current = null;

    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = setInterval(() => {
      setElapsedSeconds((prev) => prev + 1);
    }, 1000);
  }, []);

  const addGPSPoint = useCallback((pt: GPSPoint) => {
    if (!isRecordingRef.current || !latestTripRef.current) return;

    const prev = latestTripRef.current;
    let addedDist = 0;
    if (lastPointRef.current) {
      addedDist = haversineDistance(
        lastPointRef.current.lat,
        lastPointRef.current.lon,
        pt.lat,
        pt.lon
      );
      // Ignore invalid NaN distances or tiny GPS jitter < 5m so the surveyed green line stays clean on the road
      if (!Number.isFinite(addedDist) || addedDist < 5) return;
    }
    lastPointRef.current = pt;

    const baseMeters = Number.isFinite(prev.totalDistanceMeters) ? prev.totalDistanceMeters : 0;
    const updatedTrip: Trip = {
      ...prev,
      totalDistanceMeters: Math.round(baseMeters + addedDist),
      path: [...prev.path, pt],
    };

    latestTripRef.current = updatedTrip;
    setCurrentTrip(updatedTrip);

    // Sync to localStorage & Supabase as soon as we have 2 points, and every 3 points thereafter
    const len = updatedTrip.path.length;
    if (len === 2 || len % 3 === 0) {
      localStorageService.saveTrip(updatedTrip).catch(() => {});
      const coords: [number, number][] = updatedTrip.path.map((p) => [p.lat, p.lon]);
      DriverCloudSyncService.syncSurveyedRoute(
        updatedTrip.id,
        coords,
        updatedTrip.totalDistanceMeters / 1000
      ).catch(() => {});
    }
  }, []);

  const recordHazard = useCallback(
    async (hazard: Hazard) => {
      if (!isRecordingRef.current) return;

      hazardCountRef.current += 1;
      setHazardCount(hazardCountRef.current);
      if (latestTripRef.current) {
        latestTripRef.current = {
          ...latestTripRef.current,
          potholesDetected: hazardCountRef.current,
        };
        setCurrentTrip(latestTripRef.current);
      }

      // Queue for offline sync
      await localStorageService.queueHazard(hazard);
    },
    []
  );

  const stopTrip = useCallback(async () => {
    const activeTrip = latestTripRef.current;
    if (!activeTrip) return null;

    isRecordingRef.current = false;
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }

    const completedTrip: Trip = {
      ...activeTrip,
      endTime: Date.now(),
      potholesDetected: hazardCountRef.current,
    };

    latestTripRef.current = null;
    await localStorageService.saveTrip(completedTrip);
    if (completedTrip.path.length >= 2) {
      const coords: [number, number][] = completedTrip.path.map((p) => [p.lat, p.lon]);
      const ok = await DriverCloudSyncService.syncSurveyedRoute(
        completedTrip.id,
        coords,
        completedTrip.totalDistanceMeters / 1000
      );
      if (ok) {
        completedTrip.syncStatus = 'synced';
        await localStorageService.saveTrip(completedTrip).catch(() => {});
      }
    }

    setIsRecording(false);
    setCurrentTrip(null);

    return completedTrip;
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, []);

  return {
    isRecording,
    currentTrip,
    elapsedSeconds,
    hazardCount,
    startTrip,
    addGPSPoint,
    recordHazard,
    stopTrip,
  };
}
