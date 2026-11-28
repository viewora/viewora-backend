-- Phase 2: minimal, owner-confirmed topology for map intelligence.
-- This tells the planner whether it is modelling one property, levels in one
-- building, or separate buildings. It never changes a published tour itself.

CREATE TABLE IF NOT EXISTS map_intelligence_plans (
  space_id UUID PRIMARY KEY REFERENCES properties(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('single_property', 'multi_floor_building', 'multi_building')),
  connect_buildings BOOLEAN,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT map_intelligence_plans_building_connection
    CHECK ((scope = 'multi_building' AND connect_buildings IS NOT NULL) OR (scope <> 'multi_building' AND connect_buildings IS NULL))
);
