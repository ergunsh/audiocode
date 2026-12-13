//! Prepared half-open intervals. Queries visit only overlapping subtrees and
//! write into caller-owned scratch; they never replay events or allocate.
use crate::error::{EngineError, Result};
use crate::render::preparation::{PlanReservation, add, multiply};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Interval {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) value: usize,
}

pub(crate) struct IntervalIndex {
    entries: Vec<Interval>,
    maximum_end: Vec<usize>,
}

impl IntervalIndex {
    pub(crate) fn prepare(
        intervals: &[Interval],
        reservation: &mut PlanReservation,
    ) -> Result<Self> {
        if intervals
            .iter()
            .any(|interval| interval.end < interval.start)
        {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "indexed interval is reversed",
            ));
        }
        // Includes the input copy during construction and maximum query scratch.
        reservation.reserve(add(
            256,
            multiply(
                intervals.len(),
                2 * std::mem::size_of::<Interval>() + 2 * std::mem::size_of::<usize>(),
            )?,
        )?)?;
        let mut entries = intervals.to_vec();
        entries.sort_unstable_by_key(|entry| (entry.start, entry.end, entry.value));
        let mut maximum_end = vec![0; entries.len()];
        fn build(
            entries: &[Interval],
            maximum_end: &mut [usize],
            begin: usize,
            end: usize,
        ) -> usize {
            if begin == end {
                return 0;
            }
            let middle = begin + (end - begin) / 2;
            let maximum = entries[middle]
                .end
                .max(build(entries, maximum_end, begin, middle))
                .max(build(entries, maximum_end, middle + 1, end));
            maximum_end[middle] = maximum;
            maximum
        }
        build(&entries, &mut maximum_end, 0, intervals.len());
        Ok(Self {
            entries,
            maximum_end,
        })
    }

    pub(crate) fn query_capacity(&self) -> usize {
        self.entries.len()
    }

    /// The visited-node count is diagnostic evidence of bounded indexed work.
    /// Results follow interval order; callers apply canonical event ordering.
    pub(crate) fn query(&self, frame: usize, output: &mut Vec<usize>) -> Result<usize> {
        if output.capacity() < self.entries.len() {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "interval query scratch was not prepared",
            ));
        }
        output.clear();
        fn visit(
            index: &IntervalIndex,
            frame: usize,
            begin: usize,
            end: usize,
            output: &mut Vec<usize>,
        ) -> usize {
            if begin == end {
                return 0;
            }
            let middle = begin + (end - begin) / 2;
            if index.maximum_end[middle] <= frame {
                return 1;
            }
            let entry = index.entries[middle];
            let mut visited = 1 + visit(index, frame, begin, middle, output);
            if entry.start <= frame {
                if frame < entry.end {
                    output.push(entry.value);
                }
                visited += visit(index, frame, middle + 1, end, output);
            }
            visited
        }
        Ok(visit(self, frame, 0, self.entries.len(), output))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepared_interval_queries_match_half_open_lifetimes_and_skip_distant_history() {
        let mut intervals = (0..100_000)
            .map(|value| Interval {
                start: value * 100,
                end: value * 100 + 75,
                value,
            })
            .collect::<Vec<_>>();
        intervals.push(Interval {
            start: 0,
            end: 10_000_000,
            value: 100_000,
        });
        intervals.push(Interval {
            start: 123,
            end: 123,
            value: 100_001,
        });
        let mut reservation = PlanReservation::default();
        let index = IntervalIndex::prepare(&intervals, &mut reservation).unwrap();
        let mut found = Vec::with_capacity(index.query_capacity());
        let pointer = found.as_ptr();
        for frame in [0, 74, 75, 123, 9_999_974, 9_999_975, 10_000_000, usize::MAX] {
            let visited = index.query(frame, &mut found).unwrap();
            let mut expected = intervals
                .iter()
                .filter(|interval| interval.start <= frame && frame < interval.end)
                .map(|interval| interval.value)
                .collect::<Vec<_>>();
            found.sort_unstable();
            expected.sort_unstable();
            assert_eq!(found, expected);
            assert!(
                visited < 128,
                "sparse distant query visited {visited} nodes"
            );
            assert_eq!(found.as_ptr(), pointer);
        }
    }
}
